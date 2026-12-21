import { normalizeLeadingSlashAlias } from '@zhixing-ai/terminal-ui/protocol';
import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  createRpcClient,
  RpcClientClosedError,
  RpcClientError,
  RpcRequestInterruptedError,
} from '@zhixing-ai/server/client';
import { createPlatformSecretStore } from '@zhixing-ai/secrets';
import { createTerminalCredentialRunner, terminalSecretPlatform } from './credential-command.js';
import { TerminalClipboard } from './clipboard.js';
import { HistoryBodyRangeCache } from './body-projection.js';
import type { TextFileMaterial } from '@zhixing-ai/core';
import type { ConversationBodyCursor, ConversationBodyPage, TranscriptToolFacts } from '@zhixing-ai/core/contracts';
import type { TranscriptByteReader, TranscriptBodyCursor } from '@zhixing-ai/core/transcript';
import { isAbsolute, join as joinPath } from 'node:path';
import { TerminalChannel, TerminalChannelRetiredError } from '@zhixing-ai/terminal-ui/channel';
import { consumeTerminalParentEndpoint, TerminalParentTransport } from '@zhixing-ai/terminal-ui/parent-transport';
import type { TerminalPreloadRelease } from './application-preload.js';
import { CheckpointDirectoryHandle } from '@zhixing-ai/mesh/filesystem';
import { TERMINAL_LIMITS, type TerminalAction, type TerminalPasteDraft, type TerminalMessage, type TerminalView, type TerminalCandidateAcceptance, type TerminalTaskStatus, type TerminalProcessStatus, type TerminalStopTarget, type TerminalEarlierReply } from '@zhixing-ai/terminal-ui/protocol';
import type { SessionEventEnvelope } from '@zhixing-ai/rpc/session-events';
import { getGlobalConfigPath, loadConfig, ConfigurationEditPendingError, CONFIGURATION_LOG_SOURCE } from '@zhixing-ai/providers/configuration';
import { beginEntryLogging } from '../logging/bootstrap.js';
import { beginRuntimeLogging, observeStartupPhase } from '../logging/runtime.js';
import { LocalLogStore } from '@zhixing-ai/core/logging/storage';
import { observeLogPhase } from '@zhixing-ai/core/logging';
import { LogFilesProcess } from '../logging/files-process.js';
import { createLogWriterProbe } from '../logging/writers.js';
import { createTerminalLogWorker, runTerminalLogObserver } from '../logging/terminal-worker.js';
import { terminalCloseDeadline, terminalWriterDeadline, TERMINAL_LOG_EXIT_RESERVE_MS } from './close-budget.js';
import { CoreHostConnection, defaultCoreHostConnectionDeps, CoreHostUnavailableError, type CoreHostLifecycleNotice } from '../runtime/core-host-connection.js';
import type { DeviceRestriction } from '../serve/device-restriction.js';
import { connectReplHost } from '../runtime/repl-host-startup.js';
import type { HostReloadOptions } from '../runtime/configuration-application.js';
import type { NodeConfigurationEditSession } from '../runtime/configuration-edit.js';
import type { ConfigEditorRuntime, SectionId } from '../config-editor/types.js';
import type { TerminalConfigurationEditor } from './configuration-editor.js';
import type { TerminalSkillsOwner } from './skills.js';
import type { TerminalSkillCommands } from './skill-commands.js';
import type { TerminalDecisionCommands } from './decision-commands.js';
import type { TerminalTrustCandidates } from './trust-candidates.js';
import type { TerminalTasks } from './tasks.js';
import type { TerminalTaskNotices } from './task-notices.js';
import type { TerminalSchedulerNotices } from './scheduler-notices.js';
import type { TerminalInformationCommands } from './information-commands.js';
import type { TerminalModelCommand } from './model-command.js';
import { TerminalSessionCommands, projectTerminalTurnOutcome, projectCommittedTerminalOutcome, type TerminalTurnOutcome } from './session-commands.js';
import { formatRelativeTimeText } from '../commands/format.js';
import { advancementProposalStalledMessage } from '@zhixing-ai/core/advancement/proposal-messages';
import type { SessionAdvancementStateSnapshot } from '@zhixing-ai/rpc';
import { parseConversationId } from '@zhixing-ai/core/conversation';
import type { SkillCatalogClient } from '@zhixing-ai/core/skills/catalog';
import { ConversationController, selectInitialConversation, type AcceptedTurn, type AdvancementOperationTarget, type AwaitingRubricConfirmationTurn, type BeginReferencedUserTurnResult, type SessionSendReferenceResult } from '../runtime/conversation-controller.js';
import { PendingInputReceiptError, RpcConversationFacade } from '../runtime/rpc-conversation-facade.js';
import { RpcWorksceneFacade } from '../runtime/rpc-workscene-facade.js';
import { RpcManagementFacade } from '../runtime/rpc-management-facade.js';
import { ReplLocalView } from '../runtime/repl-local-view.js';
import { createRuntimeConfigurationProvider } from '../runtime/runtime-configuration-provider.js';
import type { AgentYield } from '@zhixing-ai/core/types';
import type { ConversationOutputSource } from '../runtime/conversation-output.js';
import { TerminalAssetClient } from './asset-client.js';
import { TerminalDisplayStore, type InitialHistoryDisplaySegment } from './display-store.js';
import { TerminalDisplayReplay, fileMaterialSegment, runOutcomeSegment, runOutcomeText, toolCardSegment, type DisplayReplaySource, type MaterialReplaySource, type RunOutcomeState, type ToolReplaySource } from './display-replay.js';
import { TOOL_HISTORY_CARD_FORMAT } from '../tool-card-format.js';
import { encodeBodyPage, type BodyPageRevision } from '@zhixing-ai/terminal-ui/body-model';
import { textFragments } from './history-segments.js';
import { TerminalBodyWork } from './body-work.js';
import { TerminalInputStore } from './input-store.js';
import { TerminalManagedFiles } from './managed-files.js';
import { TerminalInputHistoryReader } from './input-history.js';
import { TerminalPendingSendStore } from './pending-send-store.js';
import { prepareSessionSendSnapshot } from './prepare-session-send.js';
import type { SessionSendSnapshotIdentity } from '../runtime/rpc-conversation-facade.js';
import { InputMaterialRegistry, createMaterialTokenPattern } from '../input-material-registry.js';
import { ingestPastedMaterials, ingestSelectedMaterial } from '../input-material-ingest.js';
import { createUserSubmission } from '../runtime/user-submission.js';
import { createAdvancementContractSelectionRequest, primaryNearbyCandidate } from '../runtime/advancement-contract-selection.js';
import { chooseTerminalSelection, terminalSelectionActions, isSelectionCancelCause, type TerminalSelectionLiveHandle, type TerminalSelectionOptions, type TerminalSelectionPage, type TerminalSelectionResponse } from './selection.js';
import { TerminalOutputProjection } from './output.js';
import { TerminalProcessSession } from './process-session.js';
import { presentRunActivity } from './run-activity.js';
import { TerminalRecovery } from './recovery.js';
import { normalizeCliArgs } from '../logging/entry-mode.js';
import { terminalEnvironment } from './environment-presentation.js';
import { RpcConfirmationBroker } from '../runtime/rpc-confirmation-broker.js';
import { projectTerminalConfirmation, resolveTerminalConfirmation } from './confirmation.js';
import { TerminalCandidatesOwner, opensManagedCandidates } from './candidates.js';
import { createStopSelectionRequest, shutdownStrategyForChoice } from '../runtime/stop-selection.js';
import { createTerminalOwnedProcessFactory, TerminalHostLauncher } from './host-launch.js';
import { boundedControlProjection } from '../runtime/control-projection.js';
import { isCommittedLifecyclePendingRpcData, recordTerminalFailure, terminalStorageFullMessage } from './failure.js';

type View = Omit<TerminalView, 'generation'>;
type SkillsBinding = { client: SkillCatalogClient; commands: TerminalSkillCommands; route(name: string): { readonly route: 'input' } | undefined };
class EmptyTerminalSubmission extends Error {}
interface TerminalHistoryState {
  /** 历史首页冻结的本地权威边界；控制恢复从这里起步 */
  historyThrough?: import('@zhixing-ai/core/authority').DurableLogCheckpoint;
  conversationId: string;
  /** 阅读代次：每个新的历史范围（启动、切换、清空、来源要求重读、离线选历史）各一代，U 只显示与视图声明相同代次的正文 */
  generation: number;
  /** 本代首页已落定：此前正文通道不发消息、不放行补读；落定后的第一条正文是完整基准 */
  settled?: boolean;
  buffered?: ConversationBodyPage;
  bodyCursor?: ConversationBodyCursor; hasMore: boolean; offline: boolean; recoveryRunIds?: readonly string[];
  /** 已读到的运行状态与已标出结果的运行：每个运行的结果行只出一次（逆序读到它的第一个片段时） */
  outcomes?: Map<string, { readonly state: RunOutcomeState; readonly reason?: string }>;
  outcomeShown?: ReadonlySet<string>;
  /** 本次阅读里状态读取失败的运行：不再重试、不标记，重新载入历史时补出 */
  outcomeUnread?: ReadonlySet<string>;
}

const HISTORY_OUTCOME_RUNS = 4096;
// 有界记忆：逆序阅读时先记入的是更新的运行，超出时先忘掉它们
function rememberOutcomeRun(outcomes: Map<string, { readonly state: RunOutcomeState; readonly reason?: string }>, runId: string,
  value: { readonly state: RunOutcomeState; readonly reason?: string }): void {
  outcomes.set(runId, value);
  while (outcomes.size > HISTORY_OUTCOME_RUNS) outcomes.delete(outcomes.keys().next().value!);
}
// 已标出结果的运行按值更新：首屏批量写入的进度快照只含已确认写入的部分，部分确认后重读不漏标
function withOutcomeShown(shown: ReadonlySet<string> | undefined, ...runIds: readonly string[]): ReadonlySet<string> {
  const next = new Set(shown); for (const runId of runIds) next.add(runId);
  while (next.size > HISTORY_OUTCOME_RUNS) next.delete(next.keys().next().value!);
  return next;
}

/** This private role is only admitted by S. It owns the single application
 * connection and configuration transaction; it never opens a terminal reader. */
export async function runTerminalApplication(timing?: {
  entryMs: number; writerDeclarationMs: number; moduleLoadMs: number; processCpuUserMs: number; processCpuSystemMs: number;
  preloadWaitMs?: number;
}, preloaded?: { readonly transport: TerminalParentTransport; readonly release: TerminalPreloadRelease }): Promise<void> {
  const instance = process.env.ZHIXING_TERMINAL_INSTANCE;
  const home = process.env.ZHIXING_TERMINAL_HOME;
  // 受管预加载时实例目录与目录身份只随 S 的放行到达，父通道也已在预加载时接管
  const directory = preloaded ? preloaded.release.directory : process.env.ZHIXING_TERMINAL_DIRECTORY;
  const directoryIdentity = preloaded ? preloaded.release.directoryIdentity : process.env.ZHIXING_TERMINAL_DIRECTORY_ID;
  const endpoint = preloaded ? undefined : consumeTerminalParentEndpoint();
  const identityPattern = process.platform === 'win32' ? /^[a-f0-9]+:[a-f0-9]{16}$/u : /^[0-9]+:[0-9]+$/u;
  if ((!preloaded && endpoint === undefined) || !instance || !/^[a-f0-9-]{36}$/u.test(instance) || !home || !isAbsolute(home) || !directory || !isAbsolute(directory) || !directoryIdentity || !identityPattern.test(directoryIdentity)) throw Error('terminal-application-admission');
  const transport = preloaded?.transport ?? new TerminalParentTransport(endpoint!);
  // Host self-execution inherits environment: never forward a surface role.
  for (const key of ['ZHIXING_TERMINAL_ROLE', 'ZHIXING_TERMINAL_INSTANCE', 'ZHIXING_TERMINAL_HOME', 'ZHIXING_TERMINAL_DIRECTORY', 'ZHIXING_TERMINAL_DIRECTORY_ID', 'ZHIXING_TERMINAL_PIPE', 'ZHIXING_TERMINAL_PRELOAD']) delete process.env[key];
  const args = normalizeCliArgs(process.argv.slice(2));
  const early = beginEntryLogging(args.length ? 'independent-command' : 'repl');
  if (timing) early.records.record({ event: 'terminalApplicationLoad', data: timing, refs: [{ kind: 'terminal', id: instance }] });
  const application = new TerminalApplication(instance, home, directory, transport, directoryIdentity, args);
  await application.run();
}

// 提议阶段的草案结果（控制域事件）：就绪，或起草失败/结果不明；轮次取原任务轮次
type ProposalStageEvent = { conversationId: string; turnId: string } & ({ kind: 'ready' } | { kind: 'stalled'; outcome: 'failed' | 'uncertain' });
function proposalStageEvent(value: unknown): ProposalStageEvent | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const event = value as Partial<SessionEventEnvelope>;
  if (event.scope !== 'control' || typeof event.conversationId !== 'string' || typeof event.runId !== 'string') return undefined;
  if (event.event === 'advancement:contract_draft') return { kind: 'ready', conversationId: event.conversationId, turnId: event.runId };
  if (event.event !== 'advancement:proposal_draft_failed') return undefined;
  const payload = event.payload;
  const outcome = payload && typeof payload === 'object' && 'outcome' in payload && payload.outcome === 'uncertain' ? 'uncertain' : 'failed';
  return { kind: 'stalled', conversationId: event.conversationId, turnId: event.runId, outcome };
}

/** 停止请求里按键时屏上运行的身份：只收有界的标识字符串；没给出即按键时屏上空闲，格式不符拒绝这次请求。 */
function terminalStopTarget(value: unknown): TerminalStopTarget | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { conversationId, turnId, runId, inputId } = value as Record<string, unknown>;
  const id = (item: unknown) => typeof item === 'string' && item.length > 0 && item.length <= 512;
  if (!id(conversationId) || [turnId, runId, inputId].some(item => item !== undefined && !id(item))) throw Error('terminal-stop-target');
  return { conversationId: conversationId as string, ...(turnId ? { turnId: turnId as string } : {}), ...(runId ? { runId: runId as string } : {}),
    ...(inputId ? { inputId: inputId as string } : {}) };
}

// 起草失败或结果不明的处理入口：与待确认任务同一入口动作，进入时按快照分流
function stalledProposalChoices(choices: View['choices']): NonNullable<View['choices']> {
  return [...(choices ?? []).filter(choice => choice.id !== 'rubric-resume'), { id: 'rubric-resume', label: '处理起草失败的任务' }];
}

type StalledProposal = AdvancementOperationTarget & { readonly draftGeneration: number; readonly outcome: 'failed' | 'uncertain' };
/** 快照里起草失败或结果不明的提议；原任务轮次与起草代次齐全才可操作。 */
function stalledProposal(conversationId: string, snapshot: SessionAdvancementStateSnapshot | undefined): StalledProposal | undefined {
  if (!snapshot || (snapshot.status !== 'draft-failed' && snapshot.status !== 'draft-uncertain') || !snapshot.originalTurnId || snapshot.draftGeneration === undefined) return undefined;
  return { conversationId, turnId: snapshot.originalTurnId, advancementSessionId: snapshot.advancementSessionId,
    draftGeneration: snapshot.draftGeneration, outcome: snapshot.status === 'draft-failed' ? 'failed' : 'uncertain' };
}

/**
 * 一次命令的进页交接。命令作用域内的第一次发布是“交接帧”（目标页、就地结果或失败说明），
 * 由发送器单独保留，真正写入界面，或被判定不再有效时结算；命令没有任何可见结果时，随操作结束结算。
 * command 请求以结算为返回时刻，界面据此结束“保持来源页”。作用域外的后台刷新、通知不会结算它。
 * 等待有上限且远低于界面动作请求的期限：首帧迟迟不来（例如宿主很慢）时如实回复“已受理、仍在打开”，
 * 会话视图带上 commandPending 直到交接结算（首帧写出时撤下；无结果结算时补发去掉它的主视图）；
 * 不会因为等首帧让请求超时成“结果未确认”，界面也不会回到看似什么都没发生的样子。
 */
const COMMAND_HANDOFF_WAIT_MS = 10_000;
class CommandHandoff {
  framed = false; started = false; settled = false;
  /** 规范命令名（分派时按命令表改写），用于“正在打开”的说明 */
  name: string;
  /** 结算时回调一次（等待到上限之后才挂上，用来撤下 commandPending） */
  onSettle?: () => void;
  readonly done: Promise<void>;
  #resolve!: () => void;
  /** 界面给这次提交的令牌：只在通过准入（started）后的交接帧上回显，界面据此在首个结果帧上收尾 */
  constructor(name: string, readonly token?: string) { this.name = name; this.done = new Promise(resolve => { this.#resolve = resolve; }); }
  settle(): void { if (!this.settled) { this.settled = true; this.#resolve(); this.onSettle?.(); } }
}

class TerminalApplication {
  readonly #files: TerminalManagedFiles;
  readonly #channel: TerminalChannel;
  readonly #hosts: TerminalHostLauncher;
  readonly #logging: ReturnType<typeof beginRuntimeLogging>;
  readonly #secretStore: ReturnType<typeof createPlatformSecretStore>;
  readonly #secretPlatform = terminalSecretPlatform(() => this.#logging.records);
  readonly #connection: CoreHostConnection;
  readonly #conversation: RpcConversationFacade;
  readonly #workscene: RpcWorksceneFacade;
  readonly #management: RpcManagementFacade;
  #resolvedLocalView?: ReplLocalView;
  readonly #assets: TerminalAssetClient;
  readonly #display: TerminalDisplayStore;
  readonly #inputs: TerminalInputStore;
  readonly #pendingSend: TerminalPendingSendStore;
  readonly #inputHistoryReader: TerminalInputHistoryReader;
  readonly #outputProjection: TerminalOutputProjection;
  readonly #processSession: TerminalProcessSession;
  readonly #recovery: TerminalRecovery;
  #processStatus?: TerminalProcessStatus;
  /** 合成状态行视图的修订号 */
  #activityRevision = 0;
  #processStatusDirty = false;
  #processStatusSending?: Promise<void>;
  readonly #bodyWork: TerminalBodyWork;
  #displayUnavailable = false;
  #displayHadGap = false;
  readonly #confirmations: RpcConfirmationBroker;
  readonly #pendingConfirmations = new Set<string>();
  #confirmation?: { id: string; invalid: boolean };
  #presentingConfirmation = false;
  #selectionDepth = 0;
  #confirmationBlocked = false;
  readonly #materials = new InputMaterialRegistry(4 * 1024 * 1024);
  readonly #candidates: TerminalCandidatesOwner;
  readonly #inputHistory: string[] = [];
  #pendingRubric?: AwaitingRubricConfirmationTurn;
  #pendingRubricResolution?: { controller: ConversationController<TerminalTurnOutcome>; conversationId: string; result: BeginReferencedUserTurnResult<TerminalTurnOutcome> };
  #deferredRubric?: Omit<AwaitingRubricConfirmationTurn, 'rubricDraft'>;
  #pendingRubricNotice?: string;
  // 提议轮次最近一次起草结果的提示：草案事件可能先于本轮运行结束到达，运行结束时据此显示，不退回“正在起草”
  #proposalStage?: { conversationId: string; turnId: string; message: string };
  // 起草失败或结果不明后已发出、回执待核对的直接执行或取消：按同一操作核对，不重发
  #stalledOperation?: AdvancementOperationTarget;
  // 本终端正在跟随的本地轮次的身份：停止请求按按键时屏上的身份与它比对，不停后来的轮次
  #activeTurn?: { readonly conversationId: string; readonly turnId: string; readonly runId?: string; readonly inputId?: string; readonly settled: Promise<unknown> };
  readonly #configPath: string;
  readonly #abort = new AbortController();
  readonly #clipboard = new TerminalClipboard(this.#abort.signal);
  readonly #requests = new Set<number>();
  readonly #completion: Promise<void>;
  readonly #state = { activeTurnPromise: null as Promise<unknown> | null };
  #resolve!: () => void;
  #controller?: ConversationController<TerminalTurnOutcome>;
  #editor?: TerminalConfigurationEditor;
  #selection?: { id: string; allowed: ReadonlySet<string>; field: boolean; resolve(selected?: TerminalSelectionResponse): void };
  #history?: TerminalHistoryState;
  readonly #historyParser = new HistoryBodyRangeCache();
  readonly #displayReplay = new TerminalDisplayReplay((source, offset) => this.#readDisplaySource(source, offset),
    source => this.#readToolFacts(source), source => this.#readMaterialFacts(source));
  #displayReplayReader?: { conversationId: string; reader: TranscriptByteReader };
  #displayStart?: number;
  #displayRevision = 0;
  #displaySent?: BodyPageRevision;
  /** 已发出完整基准的历史范围；换代后的第一条正文发完整页 */
  #displayBase?: TerminalHistoryState;
  /** 在途的本机正文重试（断线返回页）；在途期间再点不生效 */
  #localRetry?: Promise<void>;
  #readingGeneration = 0;
  #closing?: Promise<void>;
  #generation = 0;
  #hello = false;
  #started = false;
  // 早启：本实例已获放行、对象与接收器已建立并完成 hello 后，N 自己发起默认会话的启动尝试；
  // U 的第一次 startup 请求只领这份回执、接上同一尝试，不重做
  #earlyStartup = false;
  #startupReceipt = false;
  // U 就绪门：U 只在建好 root 并收到 application-ready 之后才发请求，故通过校验的第一条 U 请求即开门（只开一次）。
  // 门前发往 U 的消息在各自生产者处等待（视图、任务与过程状态沿用既有合并），不另设队列；N↔S 的资产、宿主、错误与关闭不经此门
  #uiOpen = false;
  #openUi!: () => void;
  readonly #uiReady = new Promise<void>(resolve => { this.#openUi = resolve; });
  #operation?: Promise<void>;
  #submittingInput = false;
  // 在途提交的输入身份：停止请求在还没有运行身份时只按它绑定目标
  #submittingInputId?: string;
  #receiptRetry?: () => void;
  #receiptRetryRequested = false;
  #skills?: TerminalSkillsOwner;
  #skillCommands?: TerminalSkillCommands;
  #decisionCommands?: TerminalDecisionCommands;
  #trustCandidates?: TerminalTrustCandidates;
  #decisionBinding?: Promise<void>;
  #conversationEpoch = 0;
  #sessionCommands?: TerminalSessionCommands;
  #tasks?: TerminalTasks;
  #taskNotices?: TerminalTaskNotices;
  #schedulerNotices?: Promise<TerminalSchedulerNotices>;
  #tasksBinding?: Promise<void>;
  #information?: TerminalInformationCommands;
  #informationBinding?: Promise<void>;
  #modelCommand?: TerminalModelCommand;
  #modelBinding?: Promise<void>;
  #activeModelRun?: object;
  #modelSession?: object;
  #taskStatus: TerminalTaskStatus = {};
  #taskStatusDirty = false;
  #taskStatusSending?: Promise<void>;
  #startupWatch?: string;
  #restrictionRecheck?: ReturnType<typeof setTimeout>;
  // 进行中的启动尝试：结束前提交一律不接纳，会话页如实投影为“启动中”，不提前提示可发送
  #startupAttempt?: object;
  #noticeDisplayReady?: Promise<void>;
  #releaseNoticeDisplay?: () => void;
  #sceneCreateAbort?: AbortController;
  readonly #localDeletions = new Set<string>();
  #skillsBinding?: Promise<SkillsBinding>;
  #historyRead?: Promise<void>;
  #historyTail: Promise<void> = Promise.resolve();
  // 安静步里做掉的准备工作（解析一份、准备进度推进）计数：取更早页据此回报有无进展
  #earlierWork = 0; #earlierPreparing = -1;
  #offlineReader?: { history: TerminalHistoryState; reader: TranscriptByteReader; cursor?: TranscriptBodyCursor };
  #nextHistoryRead = false;
  #readOnlyNeedsReset = false;
  #historySelection = false;
  #lastRequest = 0;
  #view: View = { kind: 'conversation', title: '知行', message: '', connected: false };
  /**
   * 当前显示的操作结果（已结束、没有后续动作的说明，例如“已取消本次配置编辑。”）的凭据。
   * 只由 #showResult 写入；普通写入一旦改变说明，凭据即失效，之后的撤回不再触碰那句普通说明。
   * 下一次有效操作（命令受理、管理面板打开、提交、打开本机历史、候选管理操作）时撤回。
   */
  #result?: object;
  #writingResult = false;
  get #mainView(): View { return this.#view; }
  set #mainView(view: View) {
    if (this.#result && !this.#writingResult && view.message !== this.#view.message) this.#result = undefined;
    this.#view = view;
  }
  #historyReturn?: View;
  #publishing?: Promise<void>;
  #nextView?: { readonly view: View; readonly current?: () => boolean };
  readonly #commandScope = new AsyncLocalStorage<CommandHandoff>();
  /** 交接帧不参与 #nextView 的合并：保留到真正写出或判定失效为止 */
  #handoffFrame?: { readonly scope: CommandHandoff; readonly view: View; readonly current?: () => boolean };
  /** 等待到上限仍未出帧的命令：发送会话视图时带上 commandPending，直到它的交接结算 */
  #pendingCommand?: CommandHandoff;

  #closeDeadline = 0;
  constructor(readonly instance: string, readonly home: string, directory: string, readonly transport: TerminalParentTransport, directoryIdentity: string, readonly args: readonly string[] = []) {
    this.#completion = new Promise(resolve => { this.#resolve = resolve; });
    this.#secretStore = createPlatformSecretStore({ homeDir: home, commandRunner: createTerminalCredentialRunner(this.#abort.signal),
      ...this.#secretPlatform });
    this.#logging = beginRuntimeLogging(home, args.length ? 'independent-command' : 'repl', undefined, undefined, undefined,
      { activityDriven: true, requireCompleteClose: true, createStore: capacity => {
        // N is already an independently supervised process. Keep the bounded
        // async store here; only physical file operations need a separate
        // killable owner. S retains its isolated store so logging cannot hold
        // the foreground supervisor's lifecycle loop.
        const createFiles = createTerminalOwnedProcessFactory('log-files');
        const files = new LogFilesProcess(home, 5000, {
          createWorker: args => createTerminalLogWorker('log-files', args),
          createWindowsSession: () => CheckpointDirectoryHandle.createWindowsSession(5000, (executable, args) =>
            createFiles(executable, args ?? [], { deadline: Date.now() + 5000 }).child),
        });
        return new LocalLogStore({ files, capacity: capacity.arbiter, observeWriters: createLogWriterProbe(home, files, process.pid, runTerminalLogObserver) });
      } });
    this.#configPath = getGlobalConfigPath(process.env, home);
    this.#channel = new TerminalChannel(instance, (packet, done) => transport.send(packet, done),
      message => this.#receive(message), reason => {
        const context = this.#channel.failureContext;
        recordTerminalFailure(this.#logging.records, context?.error ?? Error(reason), reason,
          { ...context, active: this.#requests.size });
        void this.#close(70, reason);
      });
    this.#recovery = new TerminalRecovery({ signal: this.#abort.signal, publish: view => this.#publish(view),
      send: message => this.#toUi(message, 'body') });
    this.#hosts = new TerminalHostLauncher(this.#channel);
    this.#connection = new CoreHostConnection({ ...defaultCoreHostConnectionDeps(home, this.#logging.records, this.#hosts.start),
      createClient: url => createRpcClient({ url, maximumPendingRequests: 12, maximumQueuedRequestBytes: 1024 * 1024 }),
      createSurfaceClient: async () => {
        this.#abort.signal.throwIfAborted();
        const { createCurrentAnchorSurfaceRpcClient } = await import('../runtime/surface-core-host-link.js');
        return createCurrentAnchorSurfaceRpcClient({ zhixingHome: home, secretStore: this.#secretStore });
      },
    });
    this.#conversation = new RpcConversationFacade(this.#connection);
    this.#conversation.onChanged(payload => {
      this.#tasks?.apply(payload);
      if (payload.change === 'modelSelection' && payload.conversationId === this.#controller?.current.conversationId) {
        void (async () => {
          await this.#localView.refresh();
          if (!this.#editor && !this.#selection && !this.#abort.signal.aborted) {
            await this.#publish(this.#mainView);
          }
        })().catch(() => {});
        return;
      }
      const reaction = this.#controller?.applySessionChanged(payload);
      if (!reaction || reaction.kind === 'ignored') return;
      if (reaction.kind === 'renamed') this.#mainView = { ...this.#mainView, title: reaction.name };
      if (reaction.kind === 'cleared') {
        this.#processSession.reset();
        this.#invalidateAuxiliary(); this.#taskNotices?.resume();
        void this.#tasks?.refresh();
        this.#showResult({ ...this.#mainView, message: '对话历史已清空。' });
      }
      if (reaction.kind === 'deleted') {
        if (this.#localDeletions.has(payload.conversationId)) return;
        this.#invalidateConversation();
      }
      void (async () => {
        if (reaction.kind === 'deleted') {
          try { await this.#controller?.newConversation(); await this.#conversationChanged(); this.#showResult({ ...this.#mainView, message: '当前对话已删除，已创建新对话。' }); }
          catch { this.#deletedCurrent(); }
        }
        await this.#publish(this.#mainView);
      })().catch(() => this.#close(70, 'terminal-session-change-undelivered'));
    });
    this.#workscene = new RpcWorksceneFacade(this.#connection);
    this.#management = new RpcManagementFacade(this.#connection);
    this.#candidates = new TerminalCandidatesOwner(() => ({ sessionBusy: !!this.#state.activeTurnPromise, workspaceId: null,
      cwd: this.#resolvedLocalView?.workspaceRoot ?? process.cwd(), target: 'cli', features: { chrome: true }, now: Date.now() }), () => this.#inputWorkspaceRoot);
    this.#assets = new TerminalAssetClient(this.#channel, this.#abort.signal);
    const createFilesystem = createTerminalOwnedProcessFactory('filesystem');
    const filesystemSession = CheckpointDirectoryHandle.createSession(5000, (executable, args) => {
      this.#abort.signal.throwIfAborted();
      const creating = new AbortController();
      const cancelCreation = () => creating.abort();
      this.#abort.signal.addEventListener('abort', cancelCreation, { once: true });
      try {
        const owned = createFilesystem(executable, args ?? [], { signal: creating.signal, deadline: Date.now() + 5000 });
        // Business cancellation seals new work. An established file owner must
        // remain alive for ManagedFiles/session cleanup under the close deadline.
        void owned.ready.finally(() => this.#abort.signal.removeEventListener('abort', cancelCreation)).catch(() => {});
        return owned.child;
      } catch (error) {
        this.#abort.signal.removeEventListener('abort', cancelCreation); throw error;
      }
    }, true);
    this.#files = new TerminalManagedFiles(directory, directoryIdentity, filesystemSession,
      () => void this.#close(74, 'terminal-filesystem-unconfirmed'));
    this.#display = new TerminalDisplayStore(directory, this.#logging.capacity.arbiter, this.#assets, this.#abort.signal, this.#files,
      record => this.#displayReplay.read(record));
    this.#inputs = new TerminalInputStore(directory, this.#logging.capacity.arbiter, this.#assets, this.#abort.signal, this.#files);
    this.#pendingSend = new TerminalPendingSendStore(this.#files, this.#logging.capacity.arbiter, this.#assets, this.#abort.signal);
    this.#inputHistoryReader = new TerminalInputHistoryReader(this.#inputs);
    this.#bodyWork = new TerminalBodyWork(this.#logging.capacity.arbiter, this.#abort.signal);
    // 启动时的配置检查模块（放行之后才装）：在等 UI 发起启动的空档里先装好，#startup 里的同一导入直接取模块缓存；
    // 只装载、不执行，失败时 #startup 按原路径再导入并照常报错
    void import('../runtime/startup-application.js').catch(() => {});
    this.#processSession = new TerminalProcessSession({
      currentConversation: () => this.#controller?.current.conversationId,
      changed: status => { this.#processStatus = status; this.#sendProcessStatus(); },
      block: block => this.#outputProjection.appendProcessBlock(block),
      thinking: (block, offset, final) => this.#outputProjection.updateThinking(block, offset, final),
      gap: () => { void this.#displayGap().catch(() => this.#close(70, 'terminal-process-gap-undelivered')); },
      columns: () => 80, // U applies actual display-cell width to the retained source tail.
    });
    const display = this.#display;
    this.#outputProjection = new TerminalOutputProjection((segment, stable) => display.append(segment, false, undefined, stable), () => this.#displayPage(), error => this.#displayGap(error), {
      get last() { return display.last; },
      work: action => this.#bodyWork.run(action),
      amend: (blockId, change) => this.#display.amend(blockId, change),
      seal: blockId => this.#display.seal(blockId),
    }, {
      accept: (event, source) => this.#processSession.acceptYield(event, source),
    });
    const releaseProcessEvents = this.#connection.onNotification('session.event', value => {
      if (value && typeof value === 'object') this.#processSession.acceptEvent(value as SessionEventEnvelope);
      const stage = proposalStageEvent(value);
      if (stage?.kind === 'ready') this.#proposalDraftReady(stage.conversationId, stage.turnId);
      else if (stage) this.#proposalDraftStalled(stage.conversationId, stage.turnId, stage.outcome);
    });
    this.#abort.signal.addEventListener('abort', releaseProcessEvents, { once: true });
    this.#confirmations = new RpcConfirmationBroker({ link: this.#connection, onResolveError: () => {
      this.#mainView = { ...this.#mainView, message: '确认应答未获得成功回执；正在重新核对请求状态，不会自动允许。' };
      void this.#publish(this.#mainView).catch(() => {});
    } });
    this.#confirmations.onRequest(request => {
      if (request.id.length > 512 || this.#pendingConfirmations.size >= 128) { void this.#close(70, 'terminal-confirmation-capacity'); return; }
      this.#pendingConfirmations.add(request.id); this.#drainConfirmations();
    });
    this.#confirmations.onInvalidated(id => {
      this.#pendingConfirmations.delete(id);
      if (this.#confirmation?.id !== id) return;
      this.#confirmation.invalid = true;
      const selection = this.#selection; this.#selection = undefined;
      if (selection) {
        selection.resolve({ itemId: 'cancelled', cancelCause: 'aborted' }); void this.#toUi({ type: 'invalidate', requestId: selection.id }).catch(() => {});
      }
    });
    this.#connection.onDisconnect(() => {
      this.#processSession.reset();
      ++this.#conversationEpoch;
      // 断线也是换代：未写出的交接帧作废，不在断线画面之前补发过期页面
      this.#dropHandoff();
      this.#invalidateAuxiliary();
      this.#sessionCommands?.invalidate();
      this.#decisionCommands?.invalidate(); this.#trustCandidates?.invalidate(); this.#candidates.close();
      this.#selection?.resolve({ itemId: 'cancelled', cancelCause: 'aborted' }); this.#selection = undefined;
      this.#mainView = { ...this.#mainView, connected: false, busy: false, connectionState: 'unavailable',
        message: '连接已断开，输入与已有内容保留。按 Enter 重试。', choices: undefined };
      if (!this.#editor && !this.#operation) void this.#publish(this.#mainView).catch(() => this.#close(70, 'view-undelivered'));
    });
    const releaseReconnected = this.#connection.onLifecycleNotice(notice => this.#reconnectedInBackground(notice));
    this.#abort.signal.addEventListener('abort', () => { releaseReconnected(); clearTimeout(this.#restrictionRecheck); }, { once: true });
  }

  // 提议后的草案异步就绪：发起端空闲时经会话快照直接拉起确认面；忙时留下继续确认的入口，不打断进行中的操作
  #proposalDraftReady(conversationId: string, turnId: string): void {
    if (this.#abort.signal.aborted || this.#controller?.current.conversationId !== conversationId) return;
    if (this.#pendingRubric || this.#deferredRubric) return;
    if (!this.#operation && !this.#editor && !this.#selection && !this.#presentingConfirmation &&
        !this.#submittingInput && !this.#state.activeTurnPromise) {
      this.#background(() => this.#resolveRubric());
      return;
    }
    const message = '验收标准已就绪，可以确认。';
    this.#proposalStage = { conversationId, turnId, message };
    this.#mainView = { ...this.#mainView, message,
      choices: [...(this.#mainView.choices ?? []).filter(choice => choice.id !== 'rubric-resume'), { id: 'rubric-resume', label: '确认验收标准' }] };
    if (!this.#editor && !this.#selection) void this.#publish(this.#mainView).catch(() => {});
  }

  // 起草失败或结果不明：底部提示换成可继续的操作（失败详情已在历史行），不再停在“正在起草”；
  // 处理入口可反复进入，进入时按会话快照的当前代次给出重试、直接执行与取消
  #proposalDraftStalled(conversationId: string, turnId: string, outcome: 'failed' | 'uncertain'): void {
    if (this.#abort.signal.aborted || this.#controller?.current.conversationId !== conversationId) return;
    const message = advancementProposalStalledMessage(outcome);
    this.#proposalStage = { conversationId, turnId, message };
    this.#mainView = { ...this.#mainView, message, choices: stalledProposalChoices(this.#mainView.choices) };
    if (!this.#editor && !this.#selection) void this.#publish(this.#mainView).catch(() => {});
  }

  // 连接链在后台重新连上（别的读取先触发了连接建立）时，断线画面按与 Enter 重试相同的启动例程恢复，
  // 不让用户对着“已断开”；进行中的启动、操作、确认、编辑与离线历史阅读不打断，仍可按 Enter
  #reconnectedInBackground(notice: CoreHostLifecycleNotice): void {
    if (notice.kind !== 'reconnected' || notice.reason !== 'connection-closed' || this.#abort.signal.aborted) return;
    if (this.#mainView.connectionState !== 'unavailable' || this.#mainView.inputReceiptPending || this.#startupAttempt ||
      this.#operation || this.#presentingConfirmation || this.#editor || this.#history?.offline) return;
    this.#background(release => this.#startup(release));
  }

  // A malformed local configuration is a recoverable startup result. Do not
  // read it while constructing the surface, before its IPC/lifecycle exists.
  get #inputWorkspaceRoot(): string | null {
    if (this.#controller?.current.mode.kind === 'workscene') return this.#resolvedLocalView?.workspaceRoot ?? null;
    return this.#resolvedLocalView?.workspaceRoot ?? process.cwd();
  }
  get #localView(): ReplLocalView {
    return this.#resolvedLocalView ??= new ReplLocalView({ management: this.#management,
      currentSceneId: () => { const mode = this.#controller?.current.mode; return mode?.kind === 'workscene' ? mode.sceneId : undefined; },
      currentConversationId: () => this.#controller?.current.conversationId,
      currentSessionMode: () => this.#controller?.current.mode.kind === 'workscene' ? 'workscene' : 'normal',
      resolveSessionModelSelection: async conversationId =>
        (await this.#conversation.getModelSelection(conversationId)).modelSelection,
      readModelCredentials: async () => {
        const [{ createLocalConfigurationApplication }, { projectRuntimeSecrets }] = await Promise.all([
          import('../serve/local-configuration-application.js'),
          import('../runtime/runtime-secret-projections.js'),
        ]);
        const localCfg = createLocalConfigurationApplication({
          homeDir: this.home,
          configPath: this.#configPath,
          store: this.#secretStore,
          records: this.#logging.bind(CONFIGURATION_LOG_SOURCE, { scope: 'storage' }),
          processIdentityResolver: this.#secretPlatform.processIdentityResolver,
        });
        return projectRuntimeSecrets((await localCfg.read({ autoMigrate: false })).credentials).providerCredentials;
      },
      resolveModelCatalog: async () => {
        const { ModelCatalogManager } = await import('@zhixing-ai/providers/configuration');
        const manager = new ModelCatalogManager({ homeDir: this.home });
        await manager.initialize();
        return manager.port();
      },
      resolveSceneWorkspace: async sceneId => {
        const scene = (await this.#workscene.list()).find(item => item.sceneId === sceneId);
        if (!scene?.workspace) return { root: null, label: '未设置工作目录' };
        const { createLocalWorkspaceClient } = await import('../runtime/local-workspace-management-host.js');
        this.#abort.signal.throwIfAborted();
        const binding = await createLocalWorkspaceClient(this.home).viewByReference({
          deviceId: scene.workspace.deviceId, bindingRef: scene.workspace.bindingRef,
        });
        return { root: binding?.path ?? null, label: binding?.path ?? `${scene.workspace.deviceName ?? '其他设备'} · ${scene.workspace.workspaceName ?? '工作目录不可用'}` };
      },
      configuration: createRuntimeConfigurationProvider(() => loadConfig({ configPath: this.#configPath })) });
  }

  async run(): Promise<void> {
    this.transport.on('message', this.#message);
    this.transport.once('disconnect', this.#disconnected);
    process.on('SIGINT', this.#interrupted);
    process.on('SIGTERM', this.#interrupted);
    process.on('uncaughtException', this.#uncaught);
    process.on('unhandledRejection', this.#uncaught);
    // S may finish spawning while this module's dependency graph is loading.
    // Announce only after the actual IPC consumer exists; no startup packet is lost.
    await this.#channel.send({ type: 'hello', role: 'application' });
    this.#beginEarlyStartup();
    await this.#completion;
  }

  // 默认会话的启动链（连接、配置检查、选会话与恢复、首屏取页与写入）只依赖放行、本进程对象与宿主连接，不依赖 U 首帧：
  // hello 之后即开始，与 U 初始化重叠；发往 U 的视图与页等门开再送，需要用户的步骤照常等 U 应答。独立命令仍等 U 的 startup
  #beginEarlyStartup(): void {
    if (this.args.length || this.#started || this.#abort.signal.aborted) return;
    this.#started = this.#earlyStartup = true;
    this.#background(release => this.#startup(release));
  }

  /** 发往 U 的消息统一经此：门开之前等门（随关闭中止，不重新开门），门开之后直接交给通道。 */
  async #toUi(message: TerminalMessage, lane?: 'body' | 'control'): Promise<void> {
    if (!this.#uiOpen) await new Promise<void>((resolve, reject) => {
      const aborted = () => reject(Error('terminal-application-closed'));
      if (this.#abort.signal.aborted) { aborted(); return; }
      this.#abort.signal.addEventListener('abort', aborted, { once: true });
      void this.#uiReady.then(() => { this.#abort.signal.removeEventListener('abort', aborted); resolve(); });
    });
    return this.#channel.send(message, lane);
  }
  readonly #message = (value: unknown): void => { this.#channel.accept(value); };
  readonly #disconnected = (): void => { void this.#close(70, 'supervisor-disconnected', false); };
  readonly #interrupted = (): void => { void this.#close(this.args.length ? 130 : 0, 'application-interrupted'); };
  readonly #uncaught = (error: unknown): void => {
    // Seal work synchronously before recorder or resource cleanup.
    this.#abort.abort();
    recordTerminalFailure(this.#logging.records, error, 'terminal-application-failed');
    void this.#close(71, 'application-failed');
  };

  #receive(message: TerminalMessage): void {
    if (message.type === 'close') {
      this.#closeDeadline = terminalCloseDeadline(this.#closeDeadline, message.deadline);
      void this.#close(this.args.length ? 130 : 0, 'supervisor-close', false); return;
    }
    if (this.#abort.signal.aborted) return;
    if (message.type === 'assets-result') { this.#assets.receive(message); return; }
    if (message.type === 'host-state') { this.#hosts.accept(message); return; }
    if (message.type === 'hello') {
      if (this.#hello || message.role !== 'application') throw Error('terminal-application-hello');
      this.#hello = true; return;
    }
    if (!this.#hello || message.type !== 'request' || !Number.isSafeInteger(message.id) || message.id <= this.#lastRequest ||
      !message.action || typeof message.action.kind !== 'string') throw Error('terminal-application-request');
    this.#lastRequest = message.id;
    // 通过握手、方向、序号与消息校验的 U 请求：U 已建 root 并收到 application-ready，开 U 就绪门
    if (!this.#uiOpen) { this.#uiOpen = true; this.#openUi(); }
    if (this.#requests.size >= TERMINAL_LIMITS.pendingRequests) {
      recordTerminalFailure(this.#logging.records, Error('terminal-application-request-capacity'), 'terminal-request-busy',
        { requestId: message.id, action: message.action.kind, active: this.#requests.size });
      void this.#channel.send({ type: 'reply', id: message.id, error: '操作正在处理中，请稍后重试；未自动重发。' })
        .catch(() => this.#close(70, 'application-reply-undelivered'));
      return;
    }
    this.#requests.add(message.id);
    // Receipt acknowledges this finite operation, not its future business result.
    this.#reply(message.id, ['input-history-next', 'input-window', 'display-earlier'].includes(message.action.kind) ? 'body' : 'control', this.#action(message.action), message.action.kind);
  }

  #reply(id: number, lane: 'body' | 'control', result: Promise<unknown>, action: string): void {
    const started = performance.now();
    // Business admission ends BEFORE the peer can see its reply. The channel
    // separately bounds replies awaiting transport ACK; those cannot retain
    // business permits after U has already released the corresponding request.
    void result.then(
      value => {
        this.#requests.delete(id);
        if (this.#closing) return;
        return this.#channel.send({ type: 'reply', id, value }, lane);
      },
      error => {
        this.#requests.delete(id);
        // 终端已在关闭、后续发布因此被拒：这是用户退出的结果，不是操作失败；真实的领域失败照常记录
        const closedByExit = this.#closing && error instanceof Error && error.message === 'terminal-application-closed';
        if (!closedByExit) {
          recordTerminalFailure(this.#logging.records, error, 'terminal-request-failed',
            { requestId: id, action, active: this.#requests.size, durationMs: Math.round(performance.now() - started) });
        }
        if (this.#closing) return;
        return this.#channel.send({ type: 'reply', id, error: '操作未完成；请查看当前页面，不会自动重发。' });
      },
    ).catch(error => {
      if (this.#closing && error instanceof TerminalChannelRetiredError) return;
      recordTerminalFailure(this.#logging.records, error, 'application-reply-undelivered', { requestId: id, action });
      return this.#close(70, 'application-reply-undelivered');
    });
  }

  async #action(action: TerminalAction): Promise<unknown> {
    if (this.args.length && !['startup', 'exit', 'interrupt', 'configuration-action', 'secret-value', 'selection', 'recovery-part', 'recovery-page', 'recovery-cancel', 'clipboard-read'].includes(action.kind)) throw Error('terminal-command-action-unavailable');
    switch (action.kind) {
      case 'startup':
        // 早启已发起的尝试：U 的第一次 startup 只领回执、接上它（不论进行中、已成功或已失败），不重做恢复、不另起宿主；再次请求照旧拒绝
        if (this.#earlyStartup && !this.#startupReceipt) { this.#startupReceipt = true; return { accepted: true }; }
        if (this.#started) throw Error('terminal-startup-already-requested');
        this.#started = this.#startupReceipt = true; this.#background(release => this.args.length ? this.#independentCommand() : this.#startup(release)); return { accepted: true };
      case 'recovery-part': case 'recovery-page': case 'recovery-cancel':
        await this.#recovery.act(action); return { accepted: true };
      case 'retry-connection':
        if (this.#mainView.inputReceiptPending) { this.#receiptRetryRequested = true; this.#receiptRetry?.(); return { accepted: true }; }
        this.#leaveHistoryRead(); this.#background(release => this.#startup(release)); return { accepted: true };
      case 'display-retry': this.#controller?.retryRecovery(); this.#background(() => this.#retryDisplay()); return { accepted: true };
      case 'local-body-retry': {
        if (typeof action.conversationId !== 'string' || !Number.isSafeInteger(action.generation)) throw Error('terminal-display-cursor');
        // 只重读失败提示所属的那一代：提示仍在、动作的会话与代次就是当前只读范围、首页未落定且没有读取在途。
        // 重复点击（重读已在途或已换代）与过期动作都不生效；不经在线恢复或重连，不改连接与输入状态。失败提示在重读成功时才清除
        const history = this.#history;
        if (!this.#localRetry && !this.#historyRead && this.#mainView.localBodyFailed && history?.offline && !history.settled &&
            history.conversationId === action.conversationId && history.generation === action.generation) {
          const work = this.#restoreReturnReading().then(() => this.#publish(this.#mainView), async error => {
            if (this.#abort.signal.aborted) return;
            recordTerminalFailure(this.#logging.records, error, 'terminal-history-read-failed');
            this.#mainView = { ...this.#mainView, localBodyFailed: true }; await this.#publish(this.#mainView);
          }).finally(() => { if (this.#localRetry === work) this.#localRetry = undefined; });
          this.#localRetry = work;
          void work.catch(() => this.#close(70, 'terminal-history-read-undelivered'));
        }
        return { accepted: true };
      }
      case 'exit': void this.#close(this.args.length ? 130 : 0, 'user-exit'); return { accepted: true };
      case 'configuration-action': case 'secret-value':
        if (!this.#editor) throw Error('terminal-editor-not-open');
        await this.#editor.act(action); return { accepted: true };
      case 'configuration-open':
        this.#background(() => this.#configuration(action.section === 'mcp' ? 'mcp' : 'config')); return { accepted: true };
      case 'selection': {
        const selection = this.#selection;
        if (!selection || selection.id !== action.requestId) throw Error('terminal-selection-expired');
        if (action.cancelled !== undefined && typeof action.cancelled !== 'boolean') throw Error('terminal-selection-cancel');
        if (action.cancelCause !== undefined && (!action.cancelled || !isSelectionCancelCause(action.cancelCause))) throw Error('terminal-selection-cause');
        if (action.cancelled && (action.itemId !== undefined || action.input !== undefined)) throw Error('terminal-selection-cancel');
        if (!action.cancelled && (!action.itemId || !selection.allowed.has(action.itemId))) throw Error('terminal-selection-invalid');
        if (action.input !== undefined && (!selection.field || typeof action.input !== 'string' || Buffer.byteLength(action.input) > 8192)) throw Error('terminal-selection-input');
        this.#selection = undefined; selection.resolve(action.cancelled ? { itemId: 'cancelled', cancelCause: action.cancelCause ?? 'escape' } : { itemId: action.itemId!, input: action.input }); return { accepted: true };
      }
      case 'confirmation': {
        const selection = this.#selection;
        if (!this.#confirmation || this.#confirmation.invalid || !selection || selection.id !== action.requestId) throw Error('terminal-confirmation-expired');
        if (action.cancelCause !== undefined && (!['reject', 'cancelled'].includes(action.action) || !isSelectionCancelCause(action.cancelCause))) throw Error('terminal-confirmation-cause');
        if (['reject', 'cancelled'].includes(action.action) && action.note !== undefined) throw Error('terminal-confirmation-cancel');
        if (!['reject', 'cancelled'].includes(action.action) && !selection.allowed.has(action.action)) throw Error('terminal-confirmation-option');
        if (action.note !== undefined && (!selection.field || typeof action.note !== 'string' || Buffer.byteLength(action.note) > 8192)) throw Error('terminal-confirmation-input');
        this.#selection = undefined;
        selection.resolve(['reject', 'cancelled'].includes(action.action) ? { itemId: 'cancelled', cancelCause: action.cancelCause ?? (action.action === 'reject' ? 'escape' : 'ctrl-c') } : { itemId: action.action, input: action.note }); return { accepted: true };
      }
      case 'display-page':
        if (action.start !== undefined && !Number.isSafeInteger(action.start)) throw Error('terminal-display-cursor');
        // 旧代的翻页请求不改新代的显示游标（它的序号属于上一代）
        if (action.generation !== this.#history?.generation) return { accepted: true };
        this.#displayStart = action.follow ? undefined : action.start;
        await this.#displayPage(); return { accepted: true };
      case 'display-earlier':
        if (!Number.isSafeInteger(action.before) || !Number.isSafeInteger(action.generation)) throw Error('terminal-display-cursor');
        return this.#displayEarlier(action.before, action.generation);
      case 'history-open': this.#background(() => this.#readOnly()); return { accepted: true };
      case 'history-close':
        this.#leaveHistoryRead();
        if (this.#mainView.kind === 'history' && this.#historyReturn) {
          this.#mainView = this.#historyReturn;
          await this.#restoreReturnReading();
          await this.#publish(this.#mainView);
        }
        return { accepted: true };
      case 'rubric-resume': this.#background(() => this.#resolveRubric()); return { accepted: true };
      case 'confirmation-retry':
        this.#confirmationBlocked = false; await this.#confirmations.refresh(); this.#drainConfirmations(); return { accepted: true };
      case 'input-candidates':
        await this.#ensureDecisionBinding();
        // 打开 /resume、/work、/trust 面板也是一次有效操作（未必执行命令）：先送达撤回帧再查询，
        // 界面此时仍在读取候选，收到会话帧后的重新查询不会让面板开合
        if (this.#result && opensManagedCandidates(action.text, action.atStart)) await this.#retractResultFrame();
        return this.#candidates.query(action.revision, action.text, action.cursor, action.atStart);
      case 'candidate-ghost': return this.#candidates.acceptGhost(action.revision);
      case 'candidate-accept': return this.#acceptCandidate(action.revision, action.id);
      case 'candidate-revoke': return this.#candidates.revokeTrust(action.revision, action.id);
      case 'candidate-manage': {
        if (this.#operation || this.#presentingConfirmation || this.#abort.signal.aborted) throw Error('另一个操作正在进行，请稍后重试。');
        if (!['delete', 'rename', 'create'].includes(action.action)) throw Error('候选操作无效。');
        const target = this.#candidates.manage(action.revision, action.action, action.id);
        // 面板里的管理操作是新的操作：上一条结果只在内存里撤回，不另发帧（发帧会让面板重新读取）；
        // 操作结束时的主视图发布不再带它
        this.#retractResult();
        // 删除（两次 Ctrl+D 即确认）不弹页面：等它结束再回复，候选面板据此刷新并说明结果；
        // 失败的说明仍由后台流程统一给出
        let settled!: (deleted: boolean) => void;
        const outcome = new Promise<boolean>(resolve => { settled = resolve; });
        this.#background(() => this.#selectionFlow(async () => {
          let done = false;
          try { await this.#ensureSessionBinding().manage(target.command, action.action, target.value, target.label); done = true; }
          finally { if (!this.#abort.signal.aborted) await this.#publish(this.#mainView); settled(done); }
        }));
        if (action.action === 'delete') return { accepted: true, deleted: await outcome };
        return { accepted: true };
      }
      case 'input-begin': this.#inputs.begin(action.inputId, action.purpose, action.bytes); return { accepted: true };
      case 'input-part': await this.#inputs.part(action.inputId, action.index, action.text, action.final); return { accepted: true };
      case 'input-release': await this.#inputs.release(action.inputId); return { accepted: true };
      case 'input-window': return this.#inputs.window(action.inputId, action.position);
      case 'input-splice': {
        return this.#inputs.editWindow(action.inputId, action.start, action.end, action.replacementId);
      }
      case 'input-references': {
        return this.#inputs.reconcileReferences(action.version, action.ids, action.completed, action.cached).then(result => {
          this.#cleanupMaterials(); return result;
        });
      }
      case 'input-history': {
        if (!Number.isSafeInteger(action.offset) || action.offset < 0 || action.offset >= this.#inputHistory.length) return { end: true };
        const id = this.#inputHistory[this.#inputHistory.length - 1 - action.offset]!;
        return this.#inputHistoryReader.open(id);
      }
      case 'input-history-next': return this.#inputHistoryReader.next(action.ticket);
      case 'input-history-end': await this.#inputHistoryReader.close(action.ticket); return { accepted: true };
      case 'paste-finish': return this.#finishPaste(action.inputId, action.draft);
      case 'clipboard-write': {
        // 屏上任何可复制的选区（正文、输入框、字段、页面文字）都经这里写系统剪贴板；唯一的例外是恢复页的保密内容，
        // 它只走终端 OSC52，不经 N。保密字段显示为掩码、不可选，到不了这里
        if (this.#recovery.active) throw Error('terminal-clipboard-context');
        return await this.#clipboard.write(action.text);
      }
      case 'clipboard-read': {
        if (action.target === 'field') {
          let text = '';
          await this.#clipboard.read(async part => { text += part; }, 8192);
          return { text }; // Dedicated fields, including secrets, never enter draft storage.
        }
        if (action.target !== 'draft' || this.args.length) throw Error('terminal-clipboard-target');
        this.#inputs.begin(action.inputId, 'paste');
        try {
          let index = 0;
          const hasText = await this.#clipboard.read(text => this.#inputs.part(action.inputId, index++, text, false));
          if (!hasText) { await this.#inputs.release(action.inputId); return { empty: true }; }
          await this.#inputs.part(action.inputId, index, '', true);
          return { accepted: true };
        } catch (error) { await this.#inputs.release(action.inputId); throw error; }
      }
      case 'input-submit':
        if (!Number.isSafeInteger(action.version) || action.version < 0) throw Error('terminal-input-version');
        if (!this.#controller || this.#connection.getStatus().kind !== 'connected' || this.#history?.offline || this.#operation) {
          await this.#toUi({ type: 'submission', inputId: action.inputId, version: action.version, accepted: false, message: '当前无法接纳输入，草稿已保留。' }); return { accepted: false };
        }
        this.#background(() => this.#submit(action.inputId, action.version)); return { accepted: true };
      case 'abort':
        // Esc 与 Ctrl+C 请求停止当前运行时给同一即时反馈；Esc 在没有运行时不会关闭终端
        if (this.#sceneCreateAbort) this.#sceneCreateAbort.abort();
        else await this.#stopShown(terminalStopTarget(action.stop), 'Esc');
        return { accepted: true };
      case 'interrupt': await this.#interrupt(terminalStopTarget(action.stop)); return { accepted: true };
      case 'status': this.#background(() => this.#status()); return { accepted: true };
      case 'command-route': return this.#commandRoute(action.name);
      case 'skills-action': return { handled: await this.#skills?.act(action.action) ?? false };
      case 'command': return this.#command(action.name, action.argument, action.handoff);
      default: throw Error('terminal-action-unavailable');
    }
  }

  #background(operation: (release: () => void) => Promise<void>): void {
    if (this.#operation || this.#presentingConfirmation || this.#abort.signal.aborted) throw Error('terminal-operation-in-progress');
    // 操作的独占部分可以提前结束：交还之后到达的提交与操作按常规准入，收尾工作不再占着准入门
    let work: Promise<void> | undefined, released = false;
    const release = () => { released = true; if (work && this.#operation === work) this.#operation = undefined; };
    // 命令发起的操作：标记已开始；操作结束时若始终没有可见结果，交接随之结算
    const handoff = this.#commandScope.getStore();
    if (handoff) handoff.started = true;
    work = operation(release).catch(async error => {
      if (this.#abort.signal.aborted) return;
      recordTerminalFailure(this.#logging.records, error, 'terminal-operation-failed');
      this.#mainView = { ...this.#mainView, busy: false, message: error instanceof ConfigurationEditPendingError
        ? error.message
        : error instanceof RpcClientError && isCommittedLifecyclePendingRpcData(error.data)
          ? error.message
          // 本机终端存储真实不足：按哪一层满了如实说明，草稿仍保留
          : terminalStorageFullMessage(error instanceof Error ? error.message : undefined)
          ?? `操作未完成：${error instanceof Error ? error.message.slice(0, 2048) : '请重试或查看运行记录。'}`,
        ...(error instanceof ConfigurationEditPendingError ? { choices: [{ id: 'config', label: '重新打开配置并核对状态' }, { id: 'exit', label: '退出终端' }] } : {}) };
      // 操作已结束：先交还准入门，再发布结果视图
      release();
      if (!this.#editor) await this.#publish(this.#mainView);
    }).finally(() => { release(); if (handoff && !handoff.framed) handoff.settle(); });
    if (!released) this.#operation = work;
    void work.catch(() => this.#close(70, 'application-operation-undelivered'));
  }

  /** Ctrl+C：先停本终端提交的这一轮，再停接上的运行；都没有时空闲才退出终端。 */
  async #interrupt(stop?: TerminalStopTarget): Promise<void> {
    if (this.#sceneCreateAbort) { this.#sceneCreateAbort.abort(); return; }
    // 按键时屏上显示着运行：只停那一次，停不到也不退出终端；按键时空闲且也没有可停的，才照原约定退出
    if (await this.#stopShown(stop, 'Ctrl+C') || stop) return;
    void this.#close(this.args.length ? 130 : 0, 'user-interrupt');
  }

  /**
   * 按按键时屏上的运行裁决停止，返回是否已请求停止。stop 只是意图与身份，能否停以权威状态为准：
   * 本地活动轮次与之匹配就停它；否则只停仍在可停目标（或委托任务）里的那一次运行。它已结束、对话已切换
   * 或无法确定时只说明，不停后来的运行。按键时空闲（没有 stop）：只停本终端仍在提交的输入或委托任务。
   */
  async #stopShown(stop: TerminalStopTarget | undefined, key: 'Esc' | 'Ctrl+C'): Promise<boolean> {
    const controller = this.#controller;
    const requested = async () => {
      this.#mainView = { ...this.#mainView, message: '已请求停止当前工作；已发生的动作不会回滚。' }; await this.#publish(this.#mainView); return true;
    };
    if (!stop) {
      if (this.#submittingInput) return this.#requestRunStop(key);
      return !!controller && await controller.abortWorksceneTask() && requested();
    }
    if (controller && stop.conversationId === controller.current.conversationId) {
      // 只按按键时的精确身份绑定：轮次、运行（两者都给时须一致），或当时在途提交的输入身份；
      // 当前本地运行不能顶替旧目标，绑定不上就不停
      const local = this.#activeTurn;
      // 缺少可比字段不算同一身份：带轮次/运行时只由二者之一的精确相等证明，输入身份只在没有轮次/运行时作证明；
      // 两边都有的字段任一不同即否决
      const proven = !!local && (stop.turnId || stop.runId
        ? (!!stop.turnId && local.turnId === stop.turnId) || (!!stop.runId && !!local.runId && local.runId === stop.runId)
        : !!stop.inputId && local.inputId === stop.inputId);
      const conflicting = !!local && ((!!stop.turnId && local.turnId !== stop.turnId) ||
        (!!stop.runId && !!local.runId && local.runId !== stop.runId) || (!!stop.inputId && !!local.inputId && local.inputId !== stop.inputId));
      const sameLocal = !!local && local.conversationId === stop.conversationId && proven && !conflicting;
      const sameSubmission = this.#submittingInput && !!stop.inputId && this.#submittingInputId === stop.inputId && !stop.turnId && !stop.runId;
      // “停当前”会作用于在途提交：另有一份新的提交在途时，匹配上的旧轮次只按它自己的运行身份停
      const otherSubmission = this.#submittingInput && this.#submittingInputId !== local?.inputId;
      if ((sameSubmission || (sameLocal && !otherSubmission)) && await this.#requestRunStop(key)) return true;
      const runId = stop.runId ?? (sameLocal ? local?.runId : undefined);
      // 本地跟随记录在终态到达时即释放，所以在等待停止请求之前取
      const followed = !!runId && controller.followsRun(runId);
      if (runId && !sameSubmission && await controller.abortRunIfActive(runId)) {
        // 请求返回前终态已经到达（例如排队中的输入被即时取消）：有本地跟随时实际结果由它写出，不再用“已请求”覆盖；
        // 没有本地跟随时只知道已结束（跟踪器不区分结束方式），如实说已结束，不说成已取消
        if (!controller.runLifecycles().some(entry => entry.runId === runId && entry.state === 'terminal')) return requested();
        if (followed) return true;
        this.#mainView = { ...this.#mainView, message: '这次运行已结束；已发生的动作不会回滚。' }; await this.#publish(this.#mainView); return true;
      }
    }
    this.#showResult({ ...this.#mainView, message: '这次运行已经结束，无需再停止。' }); await this.#publish(this.#mainView);
    return false;
  }

  /**
   * 请求停止正在提交或运行的这一轮，并先如实反馈“已请求”；没有可停的运行时返回 false，由调用方决定后续。
   * 停止要等 Owner 耐久裁决与执行收束，运行终态到达后由实际结果覆盖，这里不声称已经停止。
   */
  async #requestRunStop(key: 'Esc' | 'Ctrl+C'): Promise<boolean> {
    if (this.#submittingInput) {
      // Record cancellation against the existing turn even before runId is
      // known. Do not block this action reply on admission itself.
      void this.#controller?.abort().catch(error => recordTerminalFailure(this.#logging.records, error, 'terminal-input-cancel-failed'));
      this.#mainView = { ...this.#mainView, message: '已请求中止；正在核对原输入，确认接纳后停止。Ctrl+R 再次核对 · 连按 Ctrl+C 退出' };
      await this.#publish(this.#mainView); this.#receiptRetry?.(); return true;
    }
    const activeTurn = this.#state.activeTurnPromise;
    if (!activeTurn) return false;
    this.#mainView = { ...this.#mainView, message: '已请求中止，正在等待处理…' };
    await this.#publish(this.#mainView);
    try { await this.#controller?.abort(); }
    catch (error) {
      // 仅当同一运行仍未收束时改写提示；已到达的终态结果不被覆盖。
      if (this.#state.activeTurnPromise === activeTurn) {
        this.#mainView = { ...this.#mainView, message: `中止请求未完成；当前运行可能仍在继续，可再次按 ${key}。` };
        await this.#publish(this.#mainView);
      }
      throw error;
    }
    return true;
  }

  async #independentCommand(): Promise<void> {
    let code = 1;
    try {
      const { independentCommandTitle, runIndependentCommand } = await import('./independent-command.js');
      this.#abort.signal.throwIfAborted();
      const title = independentCommandTitle(this.args);
      const publishExecuting = async () => {
        if (!this.#abort.signal.aborted && !this.#recovery.active && !this.#editor && !this.#selection) {
          await this.#publish({ kind: 'command', title, message: '正在执行命令…', busy: true });
        }
      };
      await publishExecuting();
      this.#abort.signal.throwIfAborted();
      code = await runIndependentCommand(this.args, {
        home: this.home, signal: this.#abort.signal, logging: this.#logging, secretStore: this.#secretStore,
        management: this.#management, recovery: this.#recovery,
        resumeExecuting: publishExecuting,
        ensureManagement: async () => { this.#abort.signal.throwIfAborted(); await this.#connection.ensure(); this.#abort.signal.throwIfAborted(); },
        choose: view => this.#choosePage(view, this.#abort.signal), send: message => this.#channel.send(message, 'body'),
        completeConfiguration: async () => {
          this.#abort.signal.throwIfAborted();
          const { checkStartupConfiguration } = await import('../runtime/startup-application.js');
          const result = await checkStartupConfiguration({ homeDir: this.home, configPath: this.#configPath, mode: 'repl', isTTY: true,
            secretStore: this.#secretStore, records: this.#logging.bind(CONFIGURATION_LOG_SOURCE, { scope: 'storage' }),
            processIdentityResolver: this.#secretPlatform.processIdentityResolver,
            edit: session => this.#edit({ initialConfig: session.config, initialCredentials: session.credentials,
              writers: { save: async edit => { await session.save(edit); } } }, '设备初始配置', ['model', 'messaging'], 'setup'),
          });
          this.#abort.signal.throwIfAborted();
          if (result.kind === 'ready' || result.kind === 'cancelled') return result.kind;
          throw Error(result.kind === 'read-unavailable' ? result.message : result.kind === 'secret-store-error' ? '本机凭据仓库不可用。' : '设备配置尚未完成。');
        },
      });
    } catch {
      if (!this.#abort.signal.aborted) await this.#channel.send({ type: 'command-output', stream: 'stderr', text: '命令未能完成；已接受的操作请按原继续命令查询。\n' }, 'body').catch(() => {});
    } finally {
      this.#recovery.close();
      void this.#close(code, code === 0 ? 'command-completed' : 'command-failed');
    }
  }

  async #startup(release: () => void = () => {}): Promise<void> {
    const attempt = {};
    // 恢复到的对话若停在起草失败或结果不明，就绪时给出处理入口
    let stalled: StalledProposal | undefined;
    this.#startupAttempt = attempt;
    // 本次启动有了结果（可接纳、不可用或失败）：先清启动态、交还准入门，再发布结果视图
    const finish = () => { if (this.#startupAttempt === attempt) this.#startupAttempt = undefined; release(); };
    // Directory preparation overlaps connection/history RPC work. It belongs
    // to the existing display queue and is joined before input admission; close
    // already drains that same queue on cancellation or an unavailable service.
    const displayPrepared = this.#display.prepare();
    void displayPrepared.catch(() => {});
    // A connection notice ends with that attempt. Clear its stored projection,
    // not just the transient starting frame; later business notices survive.
    if (this.#mainView.connectionState) this.#mainView = { ...this.#mainView, message: undefined };
    const starting = this.#publish({ ...this.#mainView, kind: 'conversation', title: this.#controller?.current.name ?? '知行',
      message: undefined, choices: undefined, busy: true, connected: false, connectionState: 'starting', readyForInput: false });
    // U 未就绪时“启动中”视图在门前等待（只留最新快照），启动链不等它送达；送达失败照常经通道失败与关闭路径收束
    if (this.#uiOpen) await starting; else void starting.catch(() => {});
    this.#invalidateAuxiliary();
    this.#holdNoticeDisplay();
    try {
    await observeStartupPhase(this.#logging.records, 'terminal.bind-tasks', () => this.#ensureTasksBinding());
    this.#taskNotices?.resume();
    const result = await connectReplHost({ connection: this.#connection, signal: this.#abort.signal, starting: () => {}, settled: () => {},
      checkConfiguration: async () => {
        this.#abort.signal.throwIfAborted();
        // Configuration/identity backends belong to this operation. Loading
        // them must not prevent the real IPC/close consumer from being installed.
        const { checkStartupConfiguration } = await observeStartupPhase(this.#logging.records, 'terminal.load-configuration', () => import('../runtime/startup-application.js'));
        this.#abort.signal.throwIfAborted();
        return checkStartupConfiguration({ homeDir: this.home, configPath: this.#configPath, mode: 'repl', isTTY: true,
        signal: this.#abort.signal, secretStore: this.#secretStore,
        processIdentityResolver: this.#secretPlatform.processIdentityResolver,
        records: this.#logging.bind(CONFIGURATION_LOG_SOURCE, { scope: 'storage' }),
        edit: session => this.#edit({ initialConfig: session.config, initialCredentials: session.credentials,
          writers: { save: async edit => { await session.save(edit); } } }, '初始配置', ['model', 'messaging'], 'setup'),
        });
      },
    });
    this.#abort.signal.throwIfAborted();
    if (result.kind === 'configuration') {
      if (result.result.kind === 'cancelled') { void this.#close(0, 'startup-cancelled'); return; }
      const message = result.result.kind === 'read-unavailable' ? result.result.message : result.result.kind === 'secret-store-error'
        ? '本机凭据仓库当前不可用。请先恢复系统凭据访问，再重试。'
        : '本机配置未就绪。请修复配置后重试，或退出查看运行记录。';
      finish(); await this.#unavailable(message); return;
    }
    if (result.kind === 'unavailable') {
      const restriction = result.error instanceof CoreHostUnavailableError ? result.error.restriction : undefined;
      finish();
      // 设备受限是宿主给出的领域状态，如实呈现，不套用“可重试”；正在取回最后一步时稍后自动复查
      if (restriction) { await this.#unavailable((result.error as CoreHostUnavailableError).publicReason, false); this.#scheduleRestrictionRecheck(restriction); return; }
      await this.#unavailable(result.error instanceof CoreHostUnavailableError ? result.error.publicReason : '本机服务连接失败。'); return;
    }
    this.#holdNoticeDisplay(); this.#taskNotices?.resume();
    if (this.#controller) {
      const reloadHistory = !!this.#history?.offline;
      if (reloadHistory) {
        this.#mainView = { kind: 'conversation', title: this.#controller.current.name, connected: true };
      }
      await this.#controller.reattachActiveObserver({ reloadHistory }); await this.#localView.refresh();
    } else {
      // 打开最近对话通常很快；旧资料升级后首次打开需先校验该对话的历史，超过片刻才如实提示，不报就绪。
      const preparing = setTimeout(() => {
        if (!this.#abort.signal.aborted) void this.#publish({ ...this.#mainView, message: '正在准备最近的对话…' }).catch(() => {});
      }, 300);
      const resumed: { stalled?: StalledProposal } = {};
      const initial = await observeStartupPhase(this.#logging.records, 'terminal.select-conversation', () => selectInitialConversation({
        list: () => this.#conversation.list(), listPage: (page) => this.#conversation.listPage(page), newConversation: () => this.#conversation.newConversation(),
        pendingContinuationConfirmation: () => this.#conversation.pendingContinuationConfirmation(),
        confirmContinuation: () => this.#conversation.confirmContinuation(),
        resumeIfExists: id => { this.#startupWatch = id; return this.#conversation.consumeResumeIfExists(id, result => {
          const snapshot = result.advancement, draft = snapshot?.pendingRubricDraft;
          if (snapshot?.status === 'awaiting-rubric-confirmation' && draft) {
            this.#deferredRubric = boundedControlProjection({ kind: 'awaiting-rubric-confirmation', conversationId: id,
              turnId: draft.originalTurnId, advancementSessionId: snapshot.advancementSessionId, rubricDraftId: draft.draftId }, 8192);
          }
          resumed.stalled = stalledProposal(id, snapshot);
          return boundedControlProjection({ ...result, advancement: undefined }, 256 * 1024);
        }); },
      }, { confirmContinuation: capabilities => this.#confirmLimited(capabilities) })).finally(() => clearTimeout(preparing));
      this.#abort.signal.throwIfAborted();
      if (this.#history?.offline || this.#display.first !== this.#display.last) {
        this.#history = undefined;
        await this.#outputProjection.reset(() => !this.#abort.signal.aborted);
        await this.#display.reset(); this.#displayStart = undefined;
      }
      this.#controller = new ConversationController({ conversation: this.#conversation, workscene: this.#workscene,
        onYield: (event, source) => this.#output(event, source),
        presentationProfile: 'bounded-v1',
        onProcess: value => this.#processSession.accept(value),
        pagedRecovery: true,
        historyThrough: () => this.#history?.conversationId === this.#controller?.current.conversationId ? this.#history?.historyThrough : undefined,
        historyRunIds: () => this.#history?.conversationId === this.#controller?.current.conversationId ? this.#history?.recoveryRunIds ?? [] : [],
        onRecoveryDrain: source => {
          this.#outputProjection.end(source.conversationId, source.turnId, source.runId);
          return this.#outputProjection.drain();
        },
        onRecoveryYield: async (event, source) => {
          this.#abort.signal.throwIfAborted();
          if (this.#history?.offline) throw Error('terminal-recovery-offline');
          this.#output(event, source);
          await this.#outputProjection.drain();
        },
        onObservedInputFragment: async input => {
          this.#abort.signal.throwIfAborted();
          if (this.#history?.offline) throw Error('terminal-recovery-offline');
          if (this.#displayUnavailable || this.#display.paused) { await this.#displayGap(); return; }
          const identity = createHash('sha256').update(JSON.stringify([input.conversationId, input.runId, input.identity])).digest('hex');
          const groupId = `received:${identity}`;
          try {
            if (input.material) {
              await this.#display.append(fileMaterialSegment({ blockId: `${groupId}:${input.part ?? 0}`, groupId }, input.material));
            } else if (input.part !== undefined) {
              await this.#display.append({
                blockId: `${groupId}:${input.part}`,
                groupId,
                role: 'user',
                text: input.text,
                contentOffset: input.partOffset ?? 0,
                final: input.partFinal ?? input.final,
              });
            } else if (input.text.length > 0 || input.contentOffset > 0) {
              await this.#display.append({ blockId: groupId, groupId, role: 'user', text: input.text, contentOffset: input.contentOffset, final: input.final });
            }
          }
          catch { await this.#displayGap(); return; }
          // Display acknowledgement is the completed store append. Refresh
          // failure cannot make this source fragment appear unconsumed.
          void this.#displayPage().catch(() => this.#close(70, 'terminal-recovery-display-undelivered'));
        },
        onRecoveryReset: async (conversationId, current) => {
          this.#processSession.reset();
          await this.#outputProjection.reset(current);
          if (!current()) return;
          this.#history = undefined;
          await this.#display.reset(); this.#displayStart = undefined;
          if (!current()) return;
          this.#openHistory(conversationId, false);
          await this.#historyPage();
        },
        projectOutcome: projectTerminalTurnOutcome,
        projectCommittedOutcome: projectCommittedTerminalOutcome,
        onRunTerminal: source => this.#processSession.end(source.conversationId, source.turnId, source.runId),
        onRecoveryState: state => {
          this.#mainView = { ...this.#mainView, bodyRecovery: state === 'idle' ? undefined : state };
          if (!this.#editor && !this.#selection) void this.#publish(this.#mainView).catch(() => {});
        },
        onObservedTurnComplete: source => this.#outputProjection.end(source.conversationId, source.turnId, source.runId),
        onNotice: () => { /* Durable/current-owner state is refreshed at the next page boundary. */ },
        // 运行的权威生命周期有变化（含结果待确认）：状态行按生命周期与待确认义务重新合成，不写进会被覆盖的一次性说明
        onRunLifecycle: () => this.#sendProcessStatus(),
        // 新的执行尝试已确证：旧尝试的过程展示作废，新尝试的帧重新开始
        onProcessAttempt: source => this.#processSession.restart(source.conversationId, source.runId, source.turnId),
      }, initial.active);
      await observeStartupPhase(this.#logging.records, 'terminal.local-description', () => this.#localView.refresh());
      this.#showResult({ kind: 'conversation', title: initial.active.name, message: initial.resumedConversationName ? '已恢复最近对话。' : '准备就绪，开始你的第一条消息。', connected: true });
      // 首屏正文到达之前先发布带标题与环境的页面（本地描述此时已就绪，不增加读取）：欢迎框先长到最终高度，
      // 正文与页面经不同通道到达时，首个可读正文帧之后欢迎框不再长高、把正在读的文字往下推
      void this.#publish({ ...this.#mainView, busy: true }).catch(() => {});
      this.#openHistory(initial.active.conversationId, false);
      await observeStartupPhase(this.#logging.records, 'terminal.initial-history', () => this.#historyPage());
      await observeStartupPhase(this.#logging.records, 'terminal.start-observer', () => this.#controller!.start());
      this.#ensureSessionBinding();
      if (initial.adoptionReview) this.#mainView = { ...this.#mainView, message: initial.adoptionReview.message };
      if (resumed.stalled?.conversationId === initial.active.conversationId) stalled = resumed.stalled;
    }
    await displayPrepared;
    this.#mainView = { ...this.#mainView, connected: true, busy: false, choices: undefined, connectionState: undefined, readyForInput: true };
    // 恢复到起草失败或结果不明的提议：给出处理入口与说明，不自动弹页
    if (stalled) this.#mainView = { ...this.#mainView, message: advancementProposalStalledMessage(stalled.outcome), choices: stalledProposalChoices(undefined) };
    this.#startupWatch = undefined;
    this.#historyReturn = undefined;
    // 待确认的验收方式是接纳新输入前的必要前置：先由选择页处理（可收起），期间会话页仍投影为启动态
    if (this.#pendingRubric || this.#deferredRubric) await this.#resolveRubric();
    // 先交还准入门再报可发送：看到可发送之后到达的提交按常规准入
    finish();
    await this.#publish(this.#mainView);
    // 交还之后可能已开始更新的启动尝试，通知显示的暂停归它管
    if (!this.#startupAttempt) this.#resumeNoticeDisplay();
    // Discovery starts after the connected first page; it is not part of N's
    // admission graph. A directly typed skill awaits this same refresh owner.
    void this.#ensureSkillsBinding().then(binding => binding.commands.refresh()).catch(error => this.#skillsFailed(error));
    void this.#tasks?.refresh();
    this.#catchUpSchedulerNotices();
    // 待处理确认的核对与运行中随时到达的确认通知同性质，不是提交前置；宿主不会因未核对而放行任何操作
    void this.#confirmations.refresh().catch(error => this.#confirmationRefreshFailed(error));
    // 输入准入已开放、可发送画面已发布：请宿主开始所选会话的消息无关准备。不等待，失败不影响输入与发送
    const usableConversationId = this.#controller?.current.conversationId;
    if (usableConversationId) void this.#prepareAfterUsable(usableConversationId).catch(() => {});
    } catch (error) {
      // 尚未建立会话就失败：没有可接纳输入的对象，如实呈现为可重试的不可用；已有会话时按常规操作失败处理
      if (this.#controller || this.#abort.signal.aborted) throw error;
      recordTerminalFailure(this.#logging.records, error, 'terminal-startup-failed');
      finish(); await this.#unavailable(`启动未完成：${error instanceof Error ? error.message.slice(0, 2048) : '请重试或查看运行记录。'}`);
    } finally {
      if (this.#startupAttempt === attempt) this.#startupAttempt = undefined;
      if (!this.#startupAttempt) this.#resumeNoticeDisplay();
    }
  }

  #confirmationRefreshFailed(error: unknown): void {
    if (this.#abort.signal.aborted) return;
    recordTerminalFailure(this.#logging.records, error, 'terminal-confirmation-refresh-failed');
    this.#mainView = { ...this.#mainView, message: '待处理确认未能核对；不会自动允许任何操作。可以重新核对。',
      choices: [{ id: 'confirmation-retry', label: '重新核对待处理确认' }] };
    if (!this.#editor && !this.#selection) void this.#publish(this.#mainView).catch(() => this.#close(70, 'terminal-confirmation-notice-undelivered'));
  }

  async #unavailable(message: string, retryable = true): Promise<void> {
    this.#invalidateAuxiliary();
    this.#mainView = { ...this.#mainView, kind: 'conversation', title: this.#controller?.current.name ?? '知行',
      message: retryable ? `${message}${/[。！？]$/u.test(message) ? '' : '。'}输入与已有内容保留，可重试。` : message, busy: false,
      connected: false, connectionState: 'unavailable', choices: undefined };
    await this.#publish(this.#mainView);
  }

  // 宿主仍在联系值班设备取回最后一步：5 秒后按同一启动例程复查（拉起方见到存活的取回中宿主只读其状态、不再拉起），
  // 状态变为终态或用户已在做别的事时不复查
  #scheduleRestrictionRecheck(restriction: DeviceRestriction): void {
    if (restriction.kind !== 'removal-retrieving' || this.#abort.signal.aborted) return;
    // 只保留一个复查责任：重排前清掉旧的；中止时由构造里的中止处理清理，不每轮新增监听
    clearTimeout(this.#restrictionRecheck);
    this.#restrictionRecheck = setTimeout(() => {
      this.#restrictionRecheck = undefined;
      if (this.#abort.signal.aborted || this.#mainView.connectionState !== 'unavailable' || this.#startupAttempt) return;
      // 页面暂忙时不打断，保留同一责任稍后接续
      if (this.#mainView.inputReceiptPending || this.#operation || this.#presentingConfirmation || this.#editor || this.#history?.offline) {
        this.#scheduleRestrictionRecheck(restriction); return;
      }
      this.#background(release => this.#startup(release));
    }, 5_000);
    this.#restrictionRecheck.unref?.();
  }

  async #confirmLimited(capabilities: readonly string[]): Promise<boolean> {
    return await this.#choose({ kind: 'selection', title: '当前会话能力受限',
      message: capabilities.join('\n'), choices: [{ id: 'continue', label: '接受以上限制并继续' }, { id: 'cancel', label: '暂不继续' }] }) === 'continue';
  }

  async #choose(view: View): Promise<string | undefined> {
    const response = await this.#choosePage(view);
    return response?.cancelCause ? undefined : response?.itemId;
  }

  async #choosePage(
    view: View,
    signalOrOptions?: AbortSignal | TerminalSelectionOptions,
  ): Promise<TerminalSelectionResponse | undefined> {
    const options =
      signalOrOptions && 'aborted' in signalOrOptions
        ? { signal: signalOrOptions }
        : signalOrOptions;
    const signal = options?.signal;
    if (signal?.aborted || this.#abort.signal.aborted) return { itemId: 'cancelled', cancelCause: 'aborted' };
    if (this.#selection) throw Error('terminal-selection-capacity');
    const id = randomUUID();
    const kind = view.kind === 'confirmation' ? 'confirmation' : 'selection';
    let resolve!: (selected?: TerminalSelectionResponse) => void;
    const response = new Promise<TerminalSelectionResponse | undefined>(done => { resolve = done; });
    const entry = { id, resolve, field: !!view.field, allowed: terminalSelectionActions(view) };
    this.#selection = entry;
    const invalidate = () => {
      if (this.#selection !== entry) return;
      this.#selection = undefined;
      resolve({ itemId: 'cancelled', cancelCause: 'aborted' });
      void this.#toUi({ type: 'invalidate', requestId: id }).catch(() => {});
    };
    const isActive = () => this.#selection === entry && !this.#abort.signal.aborted;
    const liveHandle: TerminalSelectionLiveHandle = {
      isActive,
      update: async nextView => {
        if (!isActive()) return false;
        const nextAllowed = terminalSelectionActions(nextView);
        entry.allowed = nextAllowed;
        entry.field = !!nextView.field;
        await this.#publish({ ...nextView, kind, requestId: id }, isActive);
        return isActive();
      },
    };
    signal?.addEventListener('abort', invalidate, { once: true });
    try {
      await this.#publish({ ...view, kind, requestId: id }, isActive);
      if (isActive()) options?.onActive?.(liveHandle);
      return await response;
    } finally {
      signal?.removeEventListener('abort', invalidate);
      // A failed transport or activation must surrender only its own page.
      invalidate();
    }
  }

  async #selectionFlow<T>(operation: () => Promise<T>): Promise<T> {
    if (this.#presentingConfirmation) throw Error('terminal-selection-occupied');
    this.#selectionDepth++;
    try { return await operation(); }
    finally { this.#selectionDepth--; this.#drainConfirmations(); }
  }

  async #readOnlyStorage() {
    const { createReadOnlyConversationStorage } = await import('../serve/conversation-storage-infrastructure.js');
    this.#abort.signal.throwIfAborted();
    return createReadOnlyConversationStorage(this.home, this.#abort.signal);
  }

  async #readOnly(): Promise<void> {
    this.#historySelection = true;
    try {
      // 打开本机历史前撤下上一条结果，再记返回快照：退出历史时不会把它带回来
      this.#retractResult();
      if (this.#mainView.kind !== 'history') this.#historyReturn = this.#mainView;
      const storage = await this.#readOnlyStorage();
      await this.#publish({ ...this.#mainView, message: '正在准备本机对话目录…' });
      const pages: Array<import('@zhixing-ai/core/conversation/application').ConversationDirectoryCursor | undefined> = [undefined];
      for (;;) {
        const result = await storage.listPage!({ limit: 24, after: pages.at(-1) });
        const entries = result.records;
        this.#abort.signal.throwIfAborted();
        if (!entries.length && pages.length === 1) { this.#mainView = { ...this.#mainView, message: '本机还没有可查看的对话历史。' }; return; }
        // 与 /resume 同一列：最近活动时间，同名对话才分得开
        const choices: { id: string; label: string; detail?: string; paging?: 'previous' | 'next'; dismiss?: boolean }[] = entries.slice(0, 24)
          .map(entry => ({ id: entry.conversationId, label: entry.name, detail: formatRelativeTimeText(entry.lastActiveAt) }));
        if (pages.length > 1) choices.push({ id: 'previous', label: '上一页', paging: 'previous' });
        if (result.next) choices.push({ id: 'next', label: '下一页', paging: 'next' });
        choices.push({ id: 'cancel', label: '返回', dismiss: true });
        const selected = await this.#choose({ kind: 'selection', title: '本机历史 · 只读', message: '只读取已保存内容，不会启动或重发任务。', choices });
        if (!selected || selected === 'cancel') return;
        if (selected === 'next' || selected === 'previous') { if (selected === 'next' && result.next) pages.push(result.next); else pages.pop(); continue; }
        const entry = entries.find(value => value.conversationId === selected)!;
        const continuing = !this.#readOnlyNeedsReset && this.#mainView.kind === 'history' && this.#history?.offline && this.#history.conversationId === selected;
        if (continuing) { await this.#displayPage(); return; }
        this.#nextHistoryRead = false;
        this.#openHistory(selected, true);
        // A committed-empty display may still own an in-flight first append.
        // Replacing history always waits for that write before resetting it.
        await this.#outputProjection.drain();
        await this.#display.reset(); this.#displayStart = undefined;
        this.#readOnlyNeedsReset = false;
        this.#mainView = { kind: 'history', title: `${entry.name} · 只读`, conversationId: selected, connected: false, message: this.#display.first === this.#display.last && this.#history?.hasMore ? '正在读取本机历史…' : undefined,
          choices: [{ id: 'retry', label: '重试连接' }, { id: 'history-open', label: '选择其他历史' },
            { id: 'history-close', label: '返回连接页 · Esc' }, { id: 'exit', label: '退出终端' }] };
        if (this.#display.first === this.#display.last) this.#loadOfflineHistory(); else await this.#displayPage(); return;
      }
    } finally { this.#historySelection = false; await this.#publishHistoryView(); }
  }

  /**
   * 安静的取更早页只更新 N 的页面投影里的“还有更早历史”，留给下一次完整发布；不发整页 view：
   * 界面收到 view 会重置候选里的两步操作（删除确认、信任撤销），后台读取不能撤销用户刚做的选择。
   * 阅读窗从 display-earlier 的回复里得到同一个 hasEarlier。
   */
  #noteHistoryView(): void {
    this.#mainView = { ...this.#mainView, historyHasMore: this.#history?.hasMore ?? false };
  }

  #publishHistoryView(): Promise<void> {
    this.#mainView = { ...this.#mainView, historyHasMore: this.#history?.hasMore ?? false };
    return this.#historySelection || this.#abort.signal.aborted ? Promise.resolve() : this.#publish(this.#mainView);
  }

  /** 新的历史范围即新的阅读代次：本代首页落定前不发正文、不放行补读，视图上的“还有更早”留待本代首页给出。 */
  #openHistory(conversationId: string, offline: boolean): TerminalHistoryState {
    this.#mainView = { ...this.#mainView, historyHasMore: undefined };
    return this.#history = { conversationId, generation: ++this.#readingGeneration, hasMore: true, offline };
  }

  #leaveHistoryRead(): void {
    this.#nextHistoryRead = false;
    if (this.#history?.offline) {
      // Invalidate the consumer immediately. The one physical read still owns
      // its lifetime; a newer navigation never spawns another concurrent read.
      this.#openHistory(this.#history.conversationId, true);
      this.#readOnlyNeedsReset = true;
    }
  }

  /**
   * 从只读历史返回：只读阅读已用同一显示存储读过别的范围。返回页若是一个会话（断线时保留着它的正文），
   * 按本机只读重建这个会话的首页，成为新的阅读代次；没有会话的连接页按自身状态呈现。返回页的连接与输入状态不变，不取得在线发送许可。
   */
  async #restoreReturnReading(): Promise<void> {
    const target = this.#mainView.kind === 'conversation' ? this.#mainView.conversationId ?? this.#controller?.current.conversationId : undefined;
    if (!target) return;
    this.#nextHistoryRead = false;
    // 绑定这次返回开的范围：等待期间若已被重连、再次打开历史等换掉，就不清新范围的显示存储，也不替它发起读取
    const history = this.#openHistory(target, true);
    await this.#outputProjection.drain();
    if (this.#history !== history || this.#abort.signal.aborted) return;
    await this.#display.reset(); this.#displayStart = undefined;
    if (this.#history !== history || this.#abort.signal.aborted) return;
    this.#readOnlyNeedsReset = false;
    this.#loadOfflineHistory();
  }

  #loadOfflineHistory(): void {
    if (this.#abort.signal.aborted || !this.#history?.offline) return;
    if (this.#historyRead) { this.#nextHistoryRead = true; return; }
    const history = this.#history;
    const work = this.#historyPage().catch(async error => {
      if (this.#abort.signal.aborted || this.#history !== history) return;
      recordTerminalFailure(this.#logging.records, error, 'terminal-history-read-failed');
      // 返回页（断线会话）的本机正文重建失败：保留它自己的断线提示，阅读行给出“本机正文恢复失败”与重试
      if (this.#mainView.kind !== 'history') { this.#mainView = { ...this.#mainView, localBodyFailed: true }; await this.#publish(this.#mainView); return; }
      this.#mainView = { ...this.#mainView, busy: false, message: '本机历史暂时无法读取。可返回连接页、重试或选择其他历史。' };
      await this.#publishHistoryView();
    }).finally(() => {
      if (this.#historyRead === work) this.#historyRead = undefined;
      const next = this.#nextHistoryRead; this.#nextHistoryRead = false;
      // 排着的下一次读取属于当前的只读范围（只读历史页，或返回页正在重建的正文）
      if (next && this.#history?.offline) this.#loadOfflineHistory();
    });
    this.#historyRead = work;
    void work.catch(() => this.#close(70, 'terminal-history-read-undelivered'));
  }

  /** 历史读取一律串行：首屏、重置、离线阅读与阅读窗的取更早页共用同一游标，不能并发推进。 */
  #historyPage(options: { quiet?: boolean; history?: TerminalHistoryState } = {}): Promise<void> {
    // 排入时绑定历史身份（调用方给出的，或此刻的当前范围）：轮到时若已换了对话（或离开离线阅读），这一步不读，不能推进新对话的游标
    const history = options.history ?? this.#history;
    const run = this.#historyTail.catch(() => {}).then(() => this.#historyPageNow(history, options));
    this.#historyTail = run.catch(() => {});
    return run;
  }

  async #historyPageNow(history: TerminalHistoryState | undefined, options: { quiet?: boolean }): Promise<void> {
    if (!history || history !== this.#history || !history.hasMore || this.#abort.signal.aborted) {
      return;
    }
    if (!history.offline) { await this.#onlineHistoryPage(history, options.quiet); return; }
    await this.#offlineHistoryPage(history, options.quiet); return;
  }

  /**
   * 阅读窗取更早一页（静默预取与用户上翻共用）：N 已存就直接读 before 之前紧邻的一页；不够时读一步源页再取。
   * 不改显示游标、跟随与补丁基准；源读安静进行（不写进度、不逐片发布），步末只发布一次 hasEarlier。
   * 只服务本代：请求的代次不是当前代、本代首页尚未落定（首屏读取由启动与切换路径负责）或处理中换了代时，不读源、不推进任何游标，
   * 回“已作废”；U 安静结束这次读取，不当成原地踏步、不报读取失败，等新代基准整体重置。
   */
  async #displayEarlier(before: number, generation: number): Promise<TerminalEarlierReply> {
    const history = this.#history;
    const stale: TerminalEarlierReply = { accepted: true, hasEarlier: true, stale: true };
    if (!history?.settled || history.generation !== generation) return stale;
    const stored = async () => before > this.#display.first ? await this.#display.before(before) : undefined;
    let page = await stored();
    // 本次是否有进展：N 已存起点前移、源游标或“还有更早”变化；准备中的页推进了游标也算。没有进展时阅读窗停止自动补读
    const mark = () => JSON.stringify([this.#earlierWork, this.#display.first, history?.hasMore, history?.bodyCursor ?? null, this.#offlineReader?.history === history ? this.#offlineReader?.cursor ?? null : null]);
    const before0 = mark();
    if (!page?.segments.length && history.hasMore) {
      // 已有读取在途（如离线阅读的读取）就先等它，读完仍不够再读一步；期间换了代就按过期回复
      if (this.#historyRead) await this.#historyRead.catch(() => {});
      if (this.#history !== history) return stale;
      page = await stored();
      if (this.#history !== history) return stale;
      if (!page?.segments.length && history.hasMore) {
        // 源读取绑定这次请求的历史范围排队：轮到时若已换代就不读，新范围的游标不会被旧请求推进
        await this.#historyPage({ quiet: true, history });
        if (this.#history !== history) return stale;
        page = await stored();
      }
    }
    if (this.#history !== history) return stale;
    return { accepted: true, hasEarlier: history.hasMore, progressed: !!page?.segments.length || mark() !== before0,
      ...(page?.segments.length ? { page } : {}) };
  }

  async #offlineHistoryPage(history: TerminalHistoryState, quiet = false): Promise<void> {
    if (this.#offlineReader?.history !== history) {
      const storage = await this.#readOnlyStorage();
      if (this.#history !== history) return;
      await this.#offlineReader?.reader.close();
      this.#abort.signal.throwIfAborted();
      if (this.#history !== history) return;
      this.#offlineReader = { history, reader: storage.openBodyReader(history.conversationId) };
    }
    const state = this.#offlineReader, current = () => this.#history === history && !this.#abort.signal.aborted;
    let projected = 0, fetched = 0;
    while (current() && projected < 4 && history.hasMore) {
      // 安静的一步至多取一页源（准备中的页也算一步），使取更早页的读取量与步数有界
      if (quiet && fetched++) break;
      const page = await state.reader.page({ cursor: state.cursor, signal: this.#abort.signal });
      if (!current()) return;
      if (page.preparing) { state.cursor = page.cursor; await new Promise<void>(setImmediate); continue; }
      const source = page.fragments[0];
      if (!source) { state.cursor = page.cursor; history.hasMore = page.hasMore; continue; }
      const blockId = `shard:${source.cursor.shard}:${source.runIndex}:${source.message}:${source.block}`;
      const role = source.type === 'thinking' ? 'thinking' : source.type === 'tool_use' ? 'tool' : source.type === 'tool_result' ? (source.isError ? 'tool-error' : 'tool') : source.role;
      const groupId = source.toolId ? `${source.cursor.shard}:${source.runIndex}:tool:${source.toolId}` : `${source.cursor.shard}:${source.runIndex}:${source.message}:${role}`;
      const replay: DisplayReplaySource = { kind: 'shard', conversationId: history.conversationId, cursor: source.cursor,
        length: source.length, markdown: source.type === 'text' && source.role === 'assistant' };
      if (source.tool) {
        // 工具卡片由读取器给的有界事实派生；冷层只存结果块坐标与格式版本
        const call = source.tool.kind === 'result' ? source.tool.call : undefined;
        await this.#display.append(toolCardSegment({ blockId, groupId }, source.tool), true, undefined, true, { kind: 'tool', via: 'shard',
          conversationId: history.conversationId, cursor: source.cursor, length: 0, markdown: false, format: TOOL_HISTORY_CARD_FORMAT,
          ...(call ? { call: { message: call.message, block: call.block } } : {}) });
        state.cursor = { ...source.cursor, offset: 0 }; projected++;
      } else if (source.material) {
        await this.#display.append(fileMaterialSegment({ blockId, groupId }, source.material), true, undefined, true, {
          kind: 'material', via: 'shard', conversationId: history.conversationId, cursor: source.cursor, length: 0, markdown: false,
        });
        state.cursor = { ...source.cursor, offset: 0 }; projected++;
      } else if (source.type === 'text' && source.role === 'assistant') {
        const before = state.cursor?.shard === source.cursor.shard && state.cursor.from === source.cursor.from && state.cursor.message === source.message && state.cursor.block === source.block
          ? Math.min(state.cursor.offset, source.length) : source.length;
        const parsed = await this.#bodyWork.run(() => this.#historyParser.read(`${history.conversationId}:${source.cursor.identity ?? ''}:${blockId}`, source.length, async offset => {
          if (!current()) throw Error('terminal-history-cancelled');
          const part = await state.reader.page({ cursor: { ...source.cursor, offset }, forward: true, signal: this.#abort.signal });
          if (part.preparing || part.fragments[0]?.offset !== offset) throw Error('terminal-history-source-changed');
          return part.fragments[0]!.text;
        }, before));
        if (!current()) return;
        if (!parsed.ready) { if (quiet) { this.#earlierWork++; break; } await new Promise<void>(setImmediate); continue; }
        for (const item of parsed.items) {
          await this.#display.append({ blockId, groupId, role, text: item.text, contentOffset: item.contentOffset, final: item.body.end, body: item.body }, true, undefined, true, replay);
          state.cursor = { ...source.cursor, offset: item.contentOffset }; if (++projected === 4) break;
        }
        if (!parsed.items.length) state.cursor = { ...source.cursor, offset: 0 };
      } else {
        for (const part of page.fragments) {
          await this.#display.append({ blockId, groupId, role, text: part.text, contentOffset: part.offset, final: part.final,
            body: { version: 1, revision: 1, kind: 'plain', end: part.final, context: { nodes: [{ kind: 'paragraph', origin: 0,
              from: part.offset, to: part.offset + part.text.length, anchor: part.offset === 0 && role !== 'user' && role !== 'thinking',
              runs: [{ from: part.offset, to: part.offset + part.text.length, text: part.text, style: 0 }] }] } } }, true, undefined, true, replay);
          state.cursor = { ...source.cursor, offset: part.offset }; if (++projected === 4) break;
        }
      }
    }
    if (current() && quiet) { this.#noteHistoryView(); return; }
    if (current()) {
      history.settled = true;
      // 只读历史页报告读取结果；为返回页重建正文时，返回页自己的提示与状态不变
      if (this.#mainView.kind === 'history') this.#mainView = { ...this.#mainView, busy: false,
        message: this.#display.first === this.#display.last ? '暂无已保存的内容。' : undefined };
      else if (this.#mainView.localBodyFailed) this.#mainView = { ...this.#mainView, localBodyFailed: undefined };
      await this.#publishHistoryView(); await this.#displayPage();
    }
  }

  async #onlineHistoryPage(owner: TerminalHistoryState, quiet = false): Promise<void> {
    // 本代首页一次性写入并整页发布（启动、切换、清空后重读都一样）：逐片出现会让预取把首页里的较早片段当成更早内容藏到上方
    const stageInitial = !quiet && !owner.settled && this.#display.first === 0 && this.#display.last === 0;
    if (!stageInitial) { await this.#readOnlineHistoryPage(owner, false, quiet); return; }
    // 首屏批量写入的显示预留与首页 RPC 并发取得；本次读取结束时未被取用的（失败、取消、代际变化、迟到）结算为 0。
    // 结算失败只会让这份占用保守地留到 S 回收本实例，不会少计
    this.#display.reserveInitialHistory();
    try { await this.#readOnlineHistoryPage(owner, true); }
    finally { await this.#display.releaseInitialHistory().catch(() => {}); }
  }

  async #readOnlineHistoryPage(owner: TerminalHistoryState, stageInitial: boolean, quiet = false): Promise<void> {
    const history = stageInitial ? { ...owner } : owner;
    const staged: InitialHistoryDisplaySegment[] = [], progressAfter: TerminalHistoryState[] = [];
    const current = () => this.#history === owner && !this.#abort.signal.aborted;
    // 结果行不推进来源游标（cursor 缺省），只随这一项的写入记下“已标出”（mark）
    const append = async (segment: InitialHistoryDisplaySegment['segment'], replay: DisplayReplaySource, cursor?: ConversationBodyCursor, mark?: () => void) => {
      if (stageInitial) {
        if (progressAfter.length) progressAfter[progressAfter.length - 1] = { ...history };
        if (cursor) history.bodyCursor = cursor;
        mark?.(); staged.push({ segment, replay }); progressAfter.push({ ...history });
      } else {
        await this.#display.append(segment, true, undefined, true, replay); if (cursor) history.bodyCursor = cursor; mark?.();
      }
    };
    // 本页出现、尚未读过状态的运行一次批量读取（每批至多 32 个）。读取失败不当作结果：这次阅读不再重试、
    // 也不标记已标出，历史照常显示；重连或重新载入历史（新的历史状态）时再读并补出
    const readOutcomes = async (page: ConversationBodyPage) => {
      const outcomes = history.outcomes ??= new Map();
      const missing = [...new Set(page.fragments.map(fragment => fragment.runId))].filter(runId => !outcomes.has(runId) && !history.outcomeUnread?.has(runId));
      for (let offset = 0; offset < missing.length && current(); offset += 32) {
        const batch = missing.slice(offset, offset + 32);
        const read = await this.#conversation.runOutcomes(history.conversationId, batch).catch(() => undefined);
        if (!read) { history.outcomeUnread = withOutcomeShown(history.outcomeUnread, ...batch); continue; }
        const found = new Map(read.entries.map(entry => [entry.runId, entry]));
        for (const runId of batch) {
          const entry = found.get(runId);
          rememberOutcomeRun(outcomes, runId, entry ? { state: entry.state, ...(entry.reason ? { reason: entry.reason } : {}) } : { state: 'unknown' as const });
        }
      }
    };
    let projected = 0;
    const originalMessage = this.#mainView.message;
    let progressMessage = originalMessage;
    const progress = (message: string) => {
      // 静默的取更早页不写进度：状态行不因后台准备闪动
      if (quiet) return;
      if (this.#mainView.message === progressMessage) { this.#mainView = { ...this.#mainView, message }; progressMessage = message; }
    };
    let fetched = 0;
    while (current() && projected < 4 && history.hasMore) {
      // 安静的一步至多取一页源（准备中的页也算一步），使取更早页的读取量与步数有界
      if (quiet && !history.buffered && fetched++) break;
      const page = history.buffered ?? await observeStartupPhase(this.#mainView.readyForInput ? undefined : this.#logging.records,
        'terminal.history-rpc', () => this.#conversation.bodyPage(history.conversationId, history.bodyCursor, { includeInputs: true }));
      if (!current()) return;
      if (page.reset) { history.buffered = undefined; history.bodyCursor = undefined; history.historyThrough = undefined; this.#historyParser.close(); throw Error('terminal-history-generation-changed'); }
      // 边界只在首页给出（含准备中的首页）；后续页的 LSN 与它不一致时不再使用
      if (page.historyThrough) history.historyThrough = page.historyThrough;
      else if (history.historyThrough && history.historyThrough.lsn !== page.historyThroughInputLsn) history.historyThrough = undefined;
      if (page.preparing) {
        history.bodyCursor = page.cursor;
        if (quiet && page.preparing.bytes !== this.#earlierPreparing) { this.#earlierPreparing = page.preparing.bytes; this.#earlierWork++; }
        progress(`正在恢复历史索引（${Math.floor(page.preparing.bytes / 1024)} / ${Math.ceil(page.preparing.total / 1024)} KiB）…`);
        if (!quiet) await this.#publishHistoryView();
        await new Promise<void>(setImmediate); continue;
      }
      history.buffered = page;
      const source = page.fragments[0];
      if (!source) { history.buffered = undefined; history.bodyCursor = page.cursor; history.hasMore = page.hasMore; continue; }
      if (!history.outcomes?.has(source.runId) && !history.outcomeUnread?.has(source.runId)) { await readOutcomes(page); if (!current()) return; }
      // 逆序读到一个运行的第一个片段，就是它在正文里的末尾：结果行先前插，落在该运行之后
      if (!history.outcomeShown?.has(source.runId)) {
        const outcome = history.outcomes?.get(source.runId), text = outcome && runOutcomeText(outcome.state, outcome.reason);
        const mark = () => { history.outcomeShown = withOutcomeShown(history.outcomeShown, source.runId); };
        if (outcome && text) {
          await append(runOutcomeSegment({ blockId: `owner-log:${source.runId}:outcome`, groupId: `${source.runId}:outcome` }, text),
            { kind: 'outcome', conversationId: history.conversationId, runId: source.runId, state: outcome.state,
              ...(outcome.reason ? { reason: outcome.reason } : {}), length: text.length, markdown: false }, undefined, mark);
          if (++projected === 4) continue;
        } else if (outcome) mark();
      }
      const blockId = `owner-log:${source.runId}:${source.cursor.history?.key ?? source.cursor.revision}:${source.message}:${source.block}`;
      const role = source.type === 'thinking' ? 'thinking' : source.type === 'tool_use' ? 'tool' : source.type === 'tool_result' ? (source.isError ? 'tool-error' : 'tool') : source.role;
      const groupId = source.toolId ? `${source.runId}:tool:${source.toolId}` : `${source.runId}:${source.message}:${role}`;
      const replay: DisplayReplaySource = { kind: 'owner', conversationId: history.conversationId, runId: source.runId, cursor: source.cursor,
        length: source.length, markdown: source.type === 'text' && source.role === 'assistant' };
      if (source.tool) {
        // 工具卡片由读取器给的有界事实派生；冷层只存结果块坐标与格式版本
        const call = source.tool.kind === 'result' ? source.tool.call : undefined;
        await append(toolCardSegment({ blockId, groupId }, source.tool), { kind: 'tool', via: 'owner', conversationId: history.conversationId,
          runId: source.runId, cursor: source.cursor, length: 0, markdown: false, format: TOOL_HISTORY_CARD_FORMAT,
          ...(call ? { call: { message: call.message, block: call.block } } : {}) }, { ...source.cursor, offset: 0 }); projected++;
      } else if (source.material) {
        await append(fileMaterialSegment({ blockId, groupId }, source.material), {
          kind: 'material', via: 'owner', conversationId: history.conversationId, runId: source.runId, cursor: source.cursor, length: 0, markdown: false,
        }, { ...source.cursor, offset: 0 }); projected++;
      } else if (source.type === 'text' && source.role === 'assistant') {
        const before = history.bodyCursor?.revision === source.cursor.revision && history.bodyCursor.message === source.message && history.bodyCursor.block === source.block
          ? Math.min(history.bodyCursor.offset, source.length) : source.length;
        const parsed = await this.#bodyWork.run(() => this.#historyParser.read(`${history.conversationId}:${source.cursor.ownerEpoch}:${source.cursor.revision}:${source.cursor.clearId ?? ''}:${blockId}`, source.length, async offset => {
          if (!current()) throw Error('terminal-history-cancelled');
          const retained = page.fragments.find(part => part.runId === source.runId && part.message === source.message && part.block === source.block &&
            part.offset <= offset && part.offset + part.text.length > offset);
          if (retained) return retained.text.slice(offset - retained.offset);
          const part = await this.#conversation.bodyPage(history.conversationId, { ...source.cursor, offset }, { direction: 'forward', runId: source.runId });
          if (part.reset || part.preparing || part.fragments[0]?.offset !== offset) throw Error('terminal-history-source-changed');
          return part.fragments[0]!.text;
        }, before));
        if (!current()) return;
        if (!parsed.ready) {
          // 安静的一步只做一份解析准备就返回，前台操作随时能插进来；下一步从同一缓冲页接着解析
          if (quiet) { this.#earlierWork++; break; }
          progress('正在恢复这条历史消息的排版…'); await this.#publishHistoryView(); continue;
        }
        for (const item of parsed.items) {
          await append({ blockId, groupId, role, text: item.text, contentOffset: item.contentOffset, final: item.body.end, body: item.body }, replay,
            { ...source.cursor, offset: item.contentOffset }); projected++;
          if (projected === 4) break;
        }
        if (!parsed.items.length) history.bodyCursor = { ...source.cursor, offset: 0 };
      } else {
        const part = source;
        await append({ blockId, groupId, role, text: part.text, contentOffset: part.offset, final: part.final,
          body: { version: 1, revision: 1, kind: 'plain', end: part.final, context: { nodes: [{ kind: 'paragraph', origin: 0,
            from: part.offset, to: part.offset + part.text.length, anchor: part.offset === 0 && role !== 'user' && role !== 'thinking',
            runs: [{ from: part.offset, to: part.offset + part.text.length, text: part.text, style: 0 }] }] } } }, replay,
          { ...source.cursor, offset: part.offset }); projected++;
      }
      // Consume only the source range actually projected. Keep the remainder
      // of this one bounded RPC page, including OTHER blocks, for the next
      // iteration. The source cursor remains authoritative across batches.
      const remaining = page.fragments.filter(part => part.runId !== source.runId || part.message !== source.message ||
        part.block !== source.block || part.offset < history.bodyCursor!.offset);
      history.buffered = remaining.length ? { ...page, fragments: remaining } : undefined;
      if (!remaining.length && !page.hasMore) history.hasMore = false;
      if (!quiet && current() && owner.settled) { await this.#displayPage(); await this.#publishHistoryView(); }
      history.recoveryRunIds = [...new Set([...(history.recoveryRunIds ?? []), source.runId])].slice(0, 4);
    }
    if (current()) {
      if (staged.length) {
        progressAfter[progressAfter.length - 1] = { ...history };
        const published = await this.#display.appendInitialHistory(staged, current, index => {
          if (current()) Object.assign(owner, progressAfter[index]);
        });
        if (!current()) return;
        if (!published) throw Error('terminal-history-generation-changed');
      }
      if (stageInitial) Object.assign(owner, history);
      if (quiet) { this.#noteHistoryView(); return; }
      // 本代首页落定：此后正文通道发本代完整基准，补读放行
      owner.settled = true;
      progress(originalMessage ?? '');
      await observeStartupPhase(this.#mainView.readyForInput ? undefined : this.#logging.records,
        // 先发布“还有更早历史”再发布首屏正文：正文到达时上方入口的事实已在，首个可读帧就带着入口
        'terminal.history-display', async () => { await this.#publishHistoryView(); await this.#displayPage(); });
    }
  }

  async #displayPage(): Promise<void> {
    // 本代首页落定之前不发正文：首页不逐片出现，换代途中的页也落不进新代
    const history = this.#history;
    if (!history?.settled) return;
    const revision = ++this.#displayRevision;
    const sourceRevision = this.#outputProjection.revision;
    let page = await this.#display.page(this.#displayStart);
    if (revision === this.#displayRevision && sourceRevision !== this.#outputProjection.revision) return this.#displayPage();
    page = this.#outputProjection.projectPage(page);
    if (revision === this.#displayRevision && history === this.#history && !this.#abort.signal.aborted) {
      if (this.#displayBase !== history) {
        // 每一代的第一条正文是完整基准：U 据此重置阅读窗口、欢迎块起点与补丁基址，本代后续补丁都引用它或其后的修订
        this.#displaySent = { revision, page }; this.#displayBase = history;
        try { await this.#toUi({ type: 'display-page', page, revision, hasEarlier: history.hasMore,
          reading: { conversationId: history.conversationId, generation: history.generation } }, 'body'); }
        catch (error) { this.#displaySent = undefined; this.#displayBase = undefined; throw error; }
        return;
      }
      const patch = encodeBodyPage(page, revision, this.#displaySent);
      // Body delivery is FIFO. Publish this base before yielding so concurrent
      // navigation can reference the already enqueued page in the same order.
      this.#displaySent = { revision, page };
      try { await this.#toUi({ type: 'display-patch', patch }, 'body'); }
      catch (error) { this.#displaySent = undefined; throw error; }
    }
  }

  /** 重读工具卡片的结果块：正序读该块即走读取器的可见性复核（清空、删除后报失效）。 */
  async #readToolFacts(source: ToolReplaySource): Promise<TranscriptToolFacts> {
    for (;;) {
      this.#abort.signal.throwIfAborted();
      let page: { readonly reset?: boolean; readonly preparing?: unknown; readonly fragments: readonly { readonly message: number; readonly block: number; readonly tool?: TranscriptToolFacts }[] };
      if (source.via === 'owner') {
        page = await this.#conversation.bodyPage(source.conversationId, { ...source.cursor, offset: 0 }, { direction: 'forward', runId: source.runId });
      } else {
        const cursor = source.cursor as import('@zhixing-ai/core/transcript').TranscriptBodyCursor;
        page = await (await this.#displayReplayBodyReader(source.conversationId)).page({ cursor: { ...cursor, offset: 0 }, forward: true, signal: this.#abort.signal });
      }
      if (page.reset) throw Error('terminal-history-generation-changed');
      if (!page.preparing) {
        const fragment = page.fragments[0];
        if (!fragment?.tool || fragment.message !== source.cursor.message || fragment.block !== source.cursor.block)
          throw Error('terminal-display-replay-source-range');
        return fragment.tool;
      }
      await new Promise<void>(setImmediate);
    }
  }

  /** 重读用户文件材料块：正序读该块即走读取器的可见性复核（清空、删除、换代后报失效），不凭缓存绕过可见性。 */
  async #readMaterialFacts(source: MaterialReplaySource): Promise<TextFileMaterial> {
    for (;;) {
      this.#abort.signal.throwIfAborted();
      let page: { readonly reset?: boolean; readonly preparing?: unknown; readonly fragments: readonly { readonly message: number; readonly block: number; readonly material?: TextFileMaterial }[] };
      if (source.via === 'owner') {
        page = await this.#conversation.bodyPage(source.conversationId, { ...source.cursor, offset: 0 }, { direction: 'forward', runId: source.runId });
      } else {
        const cursor = source.cursor as import('@zhixing-ai/core/transcript').TranscriptBodyCursor;
        page = await (await this.#displayReplayBodyReader(source.conversationId)).page({ cursor: { ...cursor, offset: 0 }, forward: true, signal: this.#abort.signal });
      }
      if (page.reset) throw Error('terminal-history-generation-changed');
      if (!page.preparing) {
        const fragment = page.fragments[0];
        if (!fragment?.material || fragment.message !== source.cursor.message || fragment.block !== source.cursor.block)
          throw Error('terminal-display-replay-source-range');
        return fragment.material;
      }
      await new Promise<void>(setImmediate);
    }
  }

  async #displayReplayBodyReader(conversationId: string) {
    if (this.#displayReplayReader?.conversationId !== conversationId) {
      const storage = await this.#readOnlyStorage();
      await this.#displayReplayReader?.reader.close();
      this.#abort.signal.throwIfAborted();
      this.#displayReplayReader = { conversationId, reader: storage.openBodyReader(conversationId) };
    }
    return this.#displayReplayReader.reader;
  }

  async #readDisplaySource(source: DisplayReplaySource, offset: number): Promise<string> {
    for (;;) {
      this.#abort.signal.throwIfAborted();
      if (source.kind === 'owner') {
        const page = await this.#conversation.bodyPage(source.conversationId, { ...source.cursor, offset }, { direction: 'forward', runId: source.runId });
        if (page.reset) throw Error('terminal-history-generation-changed');
        if (!page.preparing) {
          const fragment = page.fragments[0];
          if (!fragment || fragment.offset !== offset) throw Error('terminal-display-replay-source-range');
          return fragment.text;
        }
      } else {
        // 工具卡片不按原文回读，由 #readToolFacts 重建
        if (source.kind !== 'shard') throw Error('terminal-display-replay-source-kind');
        const page = await (await this.#displayReplayBodyReader(source.conversationId)).page({ cursor: { ...source.cursor, offset }, forward: true, signal: this.#abort.signal });
        if (!page.preparing) {
          const fragment = page.fragments[0];
          if (!fragment || fragment.offset !== offset) throw Error('terminal-display-replay-source-range');
          return fragment.text;
        }
      }
      await new Promise<void>(setImmediate);
    }
  }

  async #displayGap(error?: unknown): Promise<void> {
    if (this.#displayUnavailable) return;
    this.#displayUnavailable = true;
    // Fixed implementation codes only. Parser input, source paths and arbitrary
    // exception text must not be copied into the runtime record.
    const reason = error instanceof Error && ['terminal-body-source-map', 'terminal-body-active-capacity',
      'terminal-body-projection-capacity', 'terminal-output-queue-capacity', 'terminal-output-retained-capacity', 'terminal-display-encoding-size',
      'terminal-display-page-size', 'terminal-frame-too-large'].includes(error.message) ? error.message : 'terminal-display-paused';
    recordTerminalFailure(this.#logging.records, error, reason);
    this.#displayHadGap = true;
    this.#outputProjection.pause();
    this.#processSession.pause('过程展示已暂停；业务执行与确认仍可继续。');
    await this.#controller?.setPresentationProfile('default').catch(() => {});
    await this.#publishHistoryView();
  }

  async #retryDisplay(): Promise<void> {
    const controller = this.#controller, conversationId = controller?.current.conversationId;
    if (!this.#displayUnavailable || !controller || !conversationId) return;
    const current = () => !this.#abort.signal.aborted && this.#controller === controller && controller.current.conversationId === conversationId;
    try {
      await this.#outputProjection.settlePaused();
      if (!current()) return;
      await this.#bodyWork.run(() => this.#display.retry());
      if (!current()) return;
      if (!await controller.setPresentationProfile('bounded-v1') || !current()) throw Error('terminal-presentation-not-accepted');
      this.#outputProjection.resume(); this.#processSession.resume(); this.#displayUnavailable = false;
      this.#mainView = { ...this.#mainView, message: '展示已恢复，仅接收新的过程内容；原有缺口仍保留。' };
    } catch {
      await controller.setPresentationProfile('default').catch(() => false);
      if (current()) this.#mainView = { ...this.#mainView, message: '展示仍暂停，已保留的内容和草稿没有删除。请释放空间后重试，或退出重开。' };
    }
    if (current()) await this.#publishHistoryView();
  }

  #sendProcessStatus(): void {
    this.#processStatusDirty = true;
    if (this.#processStatusSending || this.#abort.signal.aborted) return;
    this.#processStatusSending = (async () => {
      while (this.#processStatusDirty && !this.#abort.signal.aborted) {
        this.#processStatusDirty = false;
        // 状态行只有一处说明：按权威生命周期合成等待、取消与待确认说明，过程展示只在当前尝试已确证时出现
        const status = presentRunActivity({ conversationId: this.#controller?.current.conversationId,
          lifecycles: this.#controller?.runLifecycles() ?? [], process: this.#processStatus, revision: ++this.#activityRevision });
        await this.#toUi({ type: 'process-status', status });
      }
    })().catch(() => this.#close(70, 'terminal-process-status-undelivered'))
      .finally(() => { this.#processStatusSending = undefined; if (this.#processStatusDirty && !this.#abort.signal.aborted) this.#sendProcessStatus(); });
  }

  async #collectInputs(): Promise<readonly string[]> {
    const removed = await this.#inputs.collect();
    this.#cleanupMaterials(); return removed;
  }

  #cleanupMaterials(): void {
    const materialIds = new Set<number>();
    for (const token of this.#inputs.handles) for (const match of token.matchAll(createMaterialTokenPattern())) materialIds.add(Number(match[2]));
    this.#materials.cleanup(materialIds);
  }

  async #finishPaste(inputId: string, draft?: TerminalPasteDraft): Promise<{ text: string; handles: readonly { token: string; id: string }[]; paste: boolean; textEdit?: true } | { edit: { inputId: string; bytes: number; cursor: number } }> {
    // Path intent is inspected only for bounded path-sized input. Large original
    // text is folded without materializing it or probing its contents as paths.
    const paste = this.#inputs.completePaste(inputId);
    if (!paste.bytes) return { text: '', handles: [], paste: false };
    // U sends a draft only after this immutable original received a textEdit preview.
    // Do not probe material paths a second time while committing that text edit.
    if (draft) return { edit: await this.#inputs.applyPaste(draft.inputId, draft.start, draft.end, inputId, draft.cursor) };
    if (paste.bytes <= 64 * 1024) {
      const text = await this.#inputs.text(inputId, 1024 * 1024 * 2);
      const material = ingestPastedMaterials(text, this.#materials, { workspaceRoot: this.#inputWorkspaceRoot, maxWorkspaceBytes: 2 * 1024 * 1024 });
      if (material.kind === 'ingested') {
        if (Buffer.byteLength(material.insertText) > 128 * 1024) throw Error('材料引用工作区不足，原有草稿和材料保留。');
        const handles = this.#inputs.registerHandles(inputId, material.insertText);
        const result = { text: material.insertText, handles, paste: false };
        // Fail this complete paste through the ordinary request error path,
        // before an oversized control reply could close the terminal channel.
        if (Buffer.byteLength(JSON.stringify(result)) > TERMINAL_LIMITS.frameBytes - 4096) throw Error('材料引用工作区不足，原有草稿和材料保留。');
        return result;
      }
      if (!paste.fold) return { text, handles: [], paste: false, textEdit: true };
    }
    return { text: paste.token, handles: [{ token: paste.token, id: inputId }], paste: true, textEdit: true };
  }

  async #acceptCandidate(revision: number, id: string): Promise<TerminalCandidateAcceptance> {
    const item = this.#candidates.accept(revision, id), payload = item.acceptPayload;
    const filePath = payload.metadata?.resolvedPath;
    if (item.providerId !== 'file' || payload.metadata?.isDirectory || typeof filePath !== 'string') {
      return { text: payload.replacement, execute: payload.execute };
    }
    const token = ingestSelectedMaterial(filePath, this.#materials, { workspaceRoot: this.#inputWorkspaceRoot });
    const inputId = randomUUID(); this.#inputs.begin(inputId, 'paste');
    await this.#inputs.part(inputId, 0, filePath, true);
    return { text: `${token} `, execute: false, inputId, handles: this.#inputs.registerHandles(inputId, token) };
  }

  async #submit(inputId: string, version: number): Promise<void> {
    this.#submittingInput = true; this.#submittingInputId = inputId;
    let settled = false;
    const settle = (accepted: boolean, message?: string) => {
      if (settled) return; settled = true;
      // 带上本次输入发生了什么：输入框所在页面据此说明，而不是只说“未接纳”
      void this.#toUi({ type: 'submission', inputId, version, accepted, ...(message ? { message } : {}) }).catch(() => this.#close(70, 'terminal-submission-undelivered'));
      if (accepted) {
        this.#inputs.transfer(`frozen:${inputId}`, `history:${inputId}`);
        this.#inputHistory.push(inputId);
        if (this.#inputHistory.length > 100) this.#inputs.forget(`history:${this.#inputHistory.shift()!}`);
      }
    };
    const submission = createUserSubmission({ commit: message => settle(true, message), reject: message => settle(false, message) });
    const releaseOutput = this.#outputProjection.hold();
    try {
      if (this.#displayUnavailable || this.#display.paused || this.#outputProjection.paused) throw Error('正文保留已暂停，当前不能接纳新输入；草稿已保留。可处理确认、中止工作或退出后重试。');
      await this.#sendPhase('send-retain', () => this.#inputs.retainDraft(`frozen:${inputId}`, inputId));
      const completed = await this.#submitPrepared(inputId, submission);
      if (!completed) return;
      releaseOutput();
      const { result, notice } = completed;
      if (result.kind === 'accepted') this.#followTurn(result.turn, inputId);
      else if (result.kind === 'awaiting-rubric-confirmation') {
        this.#pendingRubric = undefined;
        this.#deferredRubric = result;
        this.#pendingRubricNotice = notice;
        this.#mainView = { ...this.#mainView, busy: false, message: notice ?? '任务等待确认。' };
        await this.#publish(this.#mainView);
        await this.#resolveRubric();
      } else {
        if (result.kind === 'cancelled') {
          this.#pendingRubric = undefined;
          this.#deferredRubric = undefined;
          this.#pendingRubricNotice = undefined;
          this.#mainView = { ...this.#mainView, choices: this.#mainView.choices?.filter(choice => choice.id !== 'rubric-resume') };
        }
        this.#mainView = { ...this.#mainView, busy: false, message: result.kind === 'submission-settled' ? result.message : result.kind === 'contract-failed' ? (notice ?? '推进准则生成失败；输入已保留。') : '已取消这次任务。' };
        await this.#publish(this.#mainView);
      }
    } catch (error) {
      if (!this.#abort.signal.aborted) submission.reject();
      this.#mainView = { ...this.#mainView, busy: false };
      throw error;
    } finally {
      this.#submittingInput = false; this.#submittingInputId = undefined; this.#receiptRetry = undefined; this.#receiptRetryRequested = false;
      this.#mainView = { ...this.#mainView, inputReceiptPending: false };
      releaseOutput();
      await this.#display.cancelAdmission();
      this.#inputs.forget(`frozen:${inputId}`); this.#inputs.published([inputId]);
      await this.#collectInputs();
    }
  }

  /** Large expansion/materials belong to the pending send only. Return from
   * this frame before opening a user-paced confirmation; its cold draft and
   * history owners, not the preparation strings, retain the original input. */
  async #submitPrepared(inputId: string, submission: ReturnType<typeof createUserSubmission>): Promise<{ result: BeginReferencedUserTurnResult<TerminalTurnOutcome>; notice?: string } | undefined> {
    const result = await this.#beginPrepared(inputId, submission);
    this.#mainView = { ...this.#mainView, inputReceiptPending: false };
    if (!result) return;
    const notice = submission.settle(result);
    if (notice) this.#mainView = { ...this.#mainView, message: notice };
    if (result.kind === 'accepted' || ((result.kind === 'awaiting-rubric-confirmation' || result.kind === 'submission-settled') && ['original-saved', 'revision-saved'].includes(result.submission?.disposition ?? ''))) {
      try {
        let offset = 0;
        let pending: { text: string; contentOffset: number } | undefined;
        for await (const page of this.#inputs.expandedPages(inputId)) {
          for (const fragment of textFragments(page)) {
            if (pending) await this.#display.append({ blockId: `input:${inputId}`, role: 'user', ...pending, final: false });
            pending = { contentOffset: offset + fragment.offset, text: fragment.text };
          }
          offset += page.length;
        }
        if (pending) await this.#display.append({ blockId: `input:${inputId}`, role: 'user', ...pending, final: true });
        await this.#displayPage();
      } catch { await this.#displayGap(); }
    }
    return { result, notice };
  }

  /** 回车到宿主收到 session.send 之间的一段（只观测）：与宿主侧首个产品调用对账。 */
  #sendPhase<T>(name: string, work: () => Promise<T>): Promise<T> {
    return observeLogPhase(this.#logging.records, `terminal.${name}`, work, { refs: [{ kind: 'terminal', id: this.instance }] });
  }

  async #beginPrepared(inputId: string, submission: ReturnType<typeof createUserSubmission>): Promise<BeginReferencedUserTurnResult<TerminalTurnOutcome> | undefined> {
    await this.#sendPhase('send-admit', () => this.#display.admit());
    // 输入被接纳：“正在提交”这句普通说明取代上一条操作结果（结果凭据随之失效），随即发布，不为此多等一帧
    this.#mainView = { ...this.#mainView, busy: true, message: '正在提交…' };
    // “正在提交”画面与随后的发送准备并行：发布按最新视图合流、按序送达（#publish），迟到的这一帧不会盖过之后的状态；
    // 送达失败按视图送不达处理，不改变这次输入的提交结果（草稿已保留，不重发）
    void this.#sendPhase('send-present', () => this.#publish(this.#mainView)).catch(() => this.#close(70, 'view-undelivered'));
    let recorded = false;
    try {
      return await this.#controller!.beginReferencedUserTurn((conversationId, turnId) =>
        this.#conversation.sendPrepared((identity, signal, maximum) => this.#sendPhase('send-prepare', () => this.#prepareSendSource(inputId, identity, signal, maximum)),
          conversationId, turnId, this.#abort.signal, (result): SessionSendReferenceResult => {
            if ('status' in result && result.status === 'awaiting-rubric-confirmation') {
              const { rubricDraft: _draft, ...identity } = result;
              return boundedControlProjection(identity, 8192);
            }
            return boundedControlProjection(result, 256 * 1024);
          }, {
            pending: async (error, automatic) => {
              if (!recorded) { recorded = true; recordTerminalFailure(this.#logging.records, error, 'terminal-input-receipt-unknown'); }
              this.#mainView = { ...this.#mainView, inputReceiptPending: true, message: automatic
                ? '正在核对原输入的接纳结果；草稿已保留，不会重复发送。'
                : '尚未确认原输入的接纳结果；Ctrl+R 再次核对 · Ctrl+C 中止' };
              await this.#publish(this.#mainView);
            },
            waitForRetry: signal => new Promise<void>((resolve, reject) => {
              const finish = () => { signal?.removeEventListener('abort', abort); this.#receiptRetry = undefined; this.#receiptRetryRequested = false; resolve(); };
              const abort = () => { signal?.removeEventListener('abort', abort); this.#receiptRetry = undefined; reject(signal?.reason); };
              this.#receiptRetry = finish;
              signal?.addEventListener('abort', abort, { once: true });
              if (signal?.aborted) abort(); else if (this.#receiptRetryRequested) finish();
            }),
          }), { onAccepted: () => submission.accept() });
    } catch (error) {
      if (!(error instanceof EmptyTerminalSubmission)) throw error;
      submission.reject(); this.#mainView = { ...this.#mainView, busy: false };
      await this.#publish(this.#mainView); return;
    }
  }

  async #prepareSendSource(inputId: string, identity: SessionSendSnapshotIdentity, signal: AbortSignal, maximumParamsBytes: number) {
    signal.throwIfAborted();
    // Expansion's two carriers have their own phase. Leave 4 MiB for its
    // finite file owner/IPC/page scratch before entering material preparation.
    // Inspect the immutable unexpanded draft: a leading paste handle is body,
    // even when its expanded contents happen to start with a slash alias.
    const head = await this.#inputs.window(inputId, 0);
    const controlHead = head.text.trimStart();
    const commandAliasOffset = head.start === 0 && normalizeLeadingSlashAlias(controlHead) !== controlHead
      ? head.text.length - controlHead.length : undefined;
    const text = await this.#inputs.expand(inputId, TERMINAL_LIMITS.rpcWorkspaceBytes - 4 * 1024 * 1024);
    await new Promise<void>(resolve => setImmediate(resolve));
    const source = await this.#pendingSend.prepare(write => prepareSessionSendSnapshot(text, identity, {
      workspaceRoot: this.#inputWorkspaceRoot, materialRegistry: this.#materials,
      signal, maximumParamsBytes, commandAliasOffset,
    }, write), signal);
    if (!source) throw new EmptyTerminalSubmission();
    return source;
  }

  async #resolveRubric(assertCaller?: () => void): Promise<void> {
    const controller = this.#controller, conversationId = controller?.current.conversationId;
    const epoch = this.#conversationEpoch;
    const current = () => {
      assertCaller?.();
      if (!controller || this.#controller !== controller || controller.current.conversationId !== conversationId ||
          epoch !== this.#conversationEpoch || !this.#mainView.connected || this.#abort.signal.aborted) throw Error('对话或连接已变化，请重新打开确认。');
    };
    current();
    const original = this.#pendingRubric ?? this.#deferredRubric ?? this.#stalledOperation;
    const resolved = this.#pendingRubricResolution;
    if (original && ((resolved && resolved.controller === controller && resolved.conversationId === conversationId) || this.#conversation.hasPendingAdvancement(conversationId!))) {
      try {
        const result = resolved && resolved.controller === controller && resolved.conversationId === conversationId
          ? resolved.result : await controller!.reconcileRubricSubmission(original);
        // Take ownership before checking a connection generation that may have
        // changed during receipt recovery. The next visit consumes this exact
        // result/Outcome, even if the run completes while the page is offline.
        if (result) this.#holdRubricResolution(controller!, conversationId!, result);
        current();
        this.#pendingRubric = undefined; this.#deferredRubric = undefined; this.#stalledOperation = undefined;
        this.#pendingRubricNotice = undefined;
        this.#pendingRubricResolution = undefined;
        if (result?.kind === 'accepted') {
          this.#mainView = { ...this.#mainView, choices: undefined };
          this.#followTurn(result.turn); return;
        }
        if (result?.kind === 'awaiting-rubric-confirmation') {
          this.#deferredRubric = boundedControlProjection(result, 8192);
          this.#pendingRubricNotice = '已核对上次操作，请确认当前验收方式。';
        } else if (result) {
          this.#mainView = { ...this.#mainView, busy: false, choices: undefined, message: result.kind === 'cancelled'
            ? '已取消这次任务。' : result.kind === 'contract-failed' ? '任务未开始执行，请查看错误后重新处理。' : result.message };
          await this.#publish(this.#mainView); return;
        }
      } catch (error) {
        current();
        if (error instanceof PendingInputReceiptError) {
          this.#mainView = { ...this.#mainView, busy: false, message: '上次操作结果尚待核对；不会重复执行。',
            choices: [{ id: 'rubric-resume', label: '核对上次操作' }] };
          await this.#publish(this.#mainView); return;
        }
        if (!this.#conversation.hasPendingAdvancement(conversationId!)) {
          this.#pendingRubric = undefined; this.#deferredRubric = undefined; this.#stalledOperation = undefined;
        }
        throw error;
      }
    }
    if (!this.#pendingRubric && !this.#deferredRubric) {
      const seen: { stalled?: StalledProposal; drafting?: boolean } = {};
      const pending = await this.#advancementSnapshot(conversationId!, snapshot => {
        current();
        seen.stalled = stalledProposal(conversationId!, snapshot);
        seen.drafting = snapshot?.status === 'proposed' || snapshot?.status === 'drafting';
        const draft = snapshot?.pendingRubricDraft;
        if (snapshot?.status !== 'awaiting-rubric-confirmation' || !draft) return undefined;
        return boundedControlProjection({ kind: 'awaiting-rubric-confirmation' as const, conversationId: conversationId!,
          turnId: draft.originalTurnId, advancementSessionId: snapshot.advancementSessionId,
          rubricDraftId: draft.draftId, rubricDraft: draft }, 256 * 1024);
      });
      current(); this.#pendingRubric = pending;
      if (!pending) {
        const target = seen.stalled;
        if (target) { await this.#selectionFlow(() => this.#stalledProposalFlow(target, current)); return; }
        // 入口所指的任务已在别处处理或进入下一阶段：按当前状态说明，收回入口
        this.#mainView = { ...this.#mainView, busy: false, choices: this.#mainView.choices?.filter(choice => choice.id !== 'rubric-resume'),
          message: seen.drafting ?'正在起草验收标准，就绪后会请你确认；确认前不执行原任务。' : '这项任务已处理或状态已变化，可用 /advancement 查看。' };
        await this.#publish(this.#mainView); return;
      }
    }
    await this.#selectionFlow(() => this.#rubricLoop(current));
  }

  /** 起草失败或结果不明：重试起草、直接执行原任务或取消任务；都按快照里的当前代次裁决，收起时任务保持原样。 */
  async #stalledProposalFlow(target: StalledProposal, current: () => void): Promise<void> {
    for (;;) {
      const selection = await this.#choose({ kind: 'selection', title: target.outcome === 'failed' ? '验收标准起草失败' : '验收标准起草结果不明',
        message: '原任务保留，尚未执行。可以重试起草、不做推进验收直接执行原任务，或取消任务；也可以收起后回复补充说明再起草。',
        choices: [{ id: 'redraft', label: '重试起草' }, { id: 'direct', label: '直接执行原任务' }, { id: 'cancel', label: '取消任务' }, { id: 'return', label: '暂时收起' }] });
      current();
      if (selection === 'redraft') {
        const result = await this.#conversation.redraftAdvancement(target.conversationId, target.advancementSessionId, target.draftGeneration);
        current();
        const stillStalled = result.advancementStatus === 'draft-failed' || result.advancementStatus === 'draft-uncertain';
        this.#mainView = { ...this.#mainView, busy: false,
          choices: stillStalled ? stalledProposalChoices(this.#mainView.choices) : this.#mainView.choices?.filter(choice => choice.id !== 'rubric-resume'),
          message: result.status === 'drafting' ? '正在重新起草验收标准，就绪后会请你确认；确认前不执行原任务。'
            : stillStalled ? '起草状态已更新，请重新进入查看当前可选操作。' : '这项任务已处理或状态已变化，可用 /advancement 查看。' };
        await this.#publish(this.#mainView); return;
      }
      if (selection === 'direct' || selection === 'cancel') {
        if (selection === 'cancel') {
          const confirmed = await this.#choose({ kind: 'selection', title: '取消这次任务？', message: '取消后不会执行原任务。', choices: [{ id: 'cancel', label: '确认取消' }, { id: 'return', label: '返回' }] });
          current();
          if (confirmed !== 'cancel') continue;
        }
        const controller = this.#controller!;
        this.#stalledOperation = target;
        this.#mainView = { ...this.#mainView, choices: [{ id: 'rubric-resume', label: '核对上次操作' }] };
        let turn: AcceptedTurn<TerminalTurnOutcome> | undefined;
        try {
          const result = await controller.cancelRubricContract(target, { executeOriginal: selection === 'direct' });
          if (result.kind === 'direct-execution') turn = result.turn;
          this.#holdRubricResolution(controller, target.conversationId, turn ? { kind: 'accepted', turn }
            : { kind: 'cancelled', conversationId: target.conversationId, turnId: target.turnId, advancementSessionId: target.advancementSessionId });
          current();
        } catch (error) {
          current();
          if (error instanceof PendingInputReceiptError) {
            this.#mainView = { ...this.#mainView, busy: false, message: '上次操作结果尚待核对；不会重复执行。', choices: [{ id: 'rubric-resume', label: '核对上次操作' }] };
            await this.#publish(this.#mainView); return;
          }
          // 宿主按代次拒绝：已在别处处理、已重试或草案已到，这次没有执行任何操作
          this.#stalledOperation = undefined;
          this.#mainView = { ...this.#mainView, busy: false, choices: this.#mainView.choices?.filter(choice => choice.id !== 'rubric-resume'),
            message: '这项任务已处理或状态已变化，本次未执行任何操作；可用 /advancement 查看。' };
          await this.#publish(this.#mainView); return;
        }
        this.#stalledOperation = undefined; this.#pendingRubricResolution = undefined;
        this.#mainView = { ...this.#mainView, choices: undefined, message: turn ? '开始执行…' : '已取消这次任务。', busy: !!turn };
        if (turn) this.#followTurn(turn); else await this.#publish(this.#mainView);
        return;
      }
      this.#mainView = { ...this.#mainView, busy: false, message: '已收起；任务保持原样，按 Enter 继续处理，也可以回复补充说明。',
        choices: stalledProposalChoices(this.#mainView.choices) };
      await this.#publish(this.#mainView); return;
    }
  }

  /** 读取对话的推进快照（待确认任务的草案）：场景会话的快照随再次进入场景给出（与 resume 同一裁决），
   *  不经普通对话目录；普通对话照旧走 session.resume */
  async #advancementSnapshot<T>(conversationId: string, consume: (snapshot: SessionAdvancementStateSnapshot | undefined) => T): Promise<T> {
    const { scope } = parseConversationId(conversationId);
    if (scope.kind === 'workscene') {
      const entered = await this.#workscene.enter(scope.sceneId);
      if (entered.conversationId !== conversationId) throw Error('待确认任务状态已变化，请重新连接后核对。');
      return consume(entered.advancement);
    }
    return this.#conversation.consumeResume(conversationId, result => consume(result.advancement));
  }

  async #loadPendingRubric(current: () => void): Promise<void> {
    current();
    if (!this.#pendingRubric && this.#deferredRubric) {
      const identity = this.#deferredRubric;
      const pending = await this.#advancementSnapshot(identity.conversationId, snapshot => {
        current();
        const draft = snapshot?.pendingRubricDraft;
        if (snapshot?.status !== 'awaiting-rubric-confirmation' || !draft || draft.originalTurnId !== identity.turnId || snapshot.advancementSessionId !== identity.advancementSessionId) throw Error('待确认任务状态已变化，请重新连接后核对。');
        return boundedControlProjection({ kind: 'awaiting-rubric-confirmation' as const, conversationId: identity.conversationId,
          turnId: draft.originalTurnId, advancementSessionId: snapshot.advancementSessionId,
          rubricDraftId: draft.draftId, rubricDraft: draft }, 256 * 1024);
      });
      current(); this.#pendingRubric = pending;
      this.#deferredRubric = undefined;
    }
  }

  async #rubricLoop(current: () => void): Promise<void> {
    while ((this.#pendingRubric || this.#deferredRubric) && !this.#abort.signal.aborted) {
      current();
      try { await this.#loadPendingRubric(current); current(); }
      catch {
        current();
        const identity = this.#deferredRubric;
        if (!identity) throw Error('待确认任务身份不可用。');
        const selection = await this.#choose({ kind: 'selection', title: '暂时无法完整显示验收方式',
          message: '任务仍保持待确认，尚未开始执行。可以重试读取、收起页面或取消任务。',
          choices: [{ id: 'retry', label: '重试读取' }, { id: 'return', label: '暂时收起' }, { id: 'cancel', label: '取消任务' }] });
        current();
        if (selection === 'retry') continue;
        if (selection === 'cancel') {
          const confirmed = await this.#choose({ kind: 'selection', title: '取消这次任务？', message: '取消后不会执行原任务。', choices: [{ id: 'cancel', label: '确认取消' }, { id: 'return', label: '返回' }] });
          current();
          if (confirmed !== 'cancel') continue;
          const controller = this.#controller!;
          this.#mainView = { ...this.#mainView, choices: [{ id: 'rubric-resume', label: '核对上次操作' }] };
          try {
            await controller.cancelRubricContract(identity);
            this.#holdRubricResolution(controller, identity.conversationId, { kind: 'cancelled',
              conversationId: identity.conversationId, turnId: identity.turnId, advancementSessionId: identity.advancementSessionId });
            current();
          } catch (error) {
            current();
            if (!(error instanceof PendingInputReceiptError)) throw error;
            this.#mainView = { ...this.#mainView, busy: false, message: '上次操作结果尚待核对；不会重复执行。',
              choices: [{ id: 'rubric-resume', label: '核对上次操作' }] };
            await this.#publish(this.#mainView); return;
          }
          this.#pendingRubricResolution = undefined;
          this.#deferredRubric = undefined; this.#pendingRubricNotice = undefined;
          this.#mainView = { ...this.#mainView, busy: false, message: '已取消这次任务。', choices: undefined };
        } else this.#mainView = { ...this.#mainView, busy: false, message: '任务保持待确认，可以继续核对。', choices: [{ id: 'rubric-resume', label: '继续确认任务' }] };
        await this.#publish(this.#mainView); return;
      }
      const pending = this.#pendingRubric!;
      const selected = await chooseTerminalSelection(createAdvancementContractSelectionRequest(pending.rubricDraft), view => this.#choosePage({
        ...view, message: [this.#pendingRubricNotice, view.message].filter(Boolean).join('\n'),
      }));
      current();
      if (!selected || selected.kind === 'cancelled') {
        const { rubricDraft: _draft, ...identity } = pending;
        this.#deferredRubric = boundedControlProjection(identity, 8192);
        this.#pendingRubric = undefined;
        this.#mainView = { ...this.#mainView, busy: false, message: [this.#pendingRubricNotice, '已收起确认面；任务保持待确认，按 Enter 继续处理。'].filter(Boolean).join('\n'), choices: [{ id: 'rubric-resume', label: '继续确认任务' }] };
        await this.#publish(this.#mainView); return;
      }
      const controller = this.#controller!;
      if (selected.value === 'edit') {
        if (!('input' in selected) || !selected.input.trim()) continue;
        await this.#publish({ ...this.#mainView, busy: true, message: '正在更新验收方式…' });
        current();
        try {
          const revised = await this.#conversation.consumeReviseAdvancement(pending.conversationId, pending.advancementSessionId, selected.input, result => {
            if (result.conversationId !== pending.conversationId || result.advancementSessionId !== pending.advancementSessionId ||
                result.rubricDraft.originalTurnId !== pending.turnId || result.rubricDraftId !== result.rubricDraft.draftId) throw Error('修订结果身份不一致，请重新核对任务。');
            return boundedControlProjection({ kind: 'awaiting-rubric-confirmation' as const, conversationId: result.conversationId,
              turnId: pending.turnId, advancementSessionId: result.advancementSessionId, rubricDraftId: result.rubricDraftId }, 8192);
          }, pending.rubricDraftId);
          this.#holdRubricResolution(controller, pending.conversationId, revised);
          current(); this.#deferredRubric = revised;
          this.#pendingRubricResolution = undefined;
          this.#pendingRubric = undefined;
          this.#pendingRubricNotice = '准则修订已保存，等待确认。';
        }
        catch (error) {
          current();
          const { rubricDraft: _draft, ...identity } = pending;
          this.#pendingRubric = undefined; this.#deferredRubric = identity;
          if (error instanceof PendingInputReceiptError) {
            this.#mainView = { ...this.#mainView, busy: false, message: '修订结果尚待核对；不会重复提交。',
              choices: [{ id: 'rubric-resume', label: '核对上次操作' }] };
            await this.#publish(this.#mainView); return;
          }
          await this.#choose({ kind: 'selection', title: '修订结果待核对', message: '尚未开始任务；返回后会重新读取当前验收方式，不会恢复旧快照。', choices: [{ id: 'return', label: '返回' }] });
          current();
        }
        continue;
      }
      let turn: AcceptedTurn<TerminalTurnOutcome> | undefined;
      this.#mainView = { ...this.#mainView, choices: [{ id: 'rubric-resume', label: '核对上次操作' }] };
      try {
      if (selected.value === 'cancel' || selected.value === 'direct') {
        const result = await controller.cancelRubricContract(pending, { executeOriginal: selected.value === 'direct' });
        if (result.kind === 'direct-execution') turn = result.turn;
        this.#holdRubricResolution(controller, pending.conversationId, turn ? { kind: 'accepted', turn }
          : { kind: 'cancelled', conversationId: pending.conversationId, turnId: pending.turnId, advancementSessionId: pending.advancementSessionId });
        current();
      } else {
        const candidate = primaryNearbyCandidate(pending.rubricDraft);
        if (selected.value === 'update-existing' && !candidate) continue;
        turn = await controller.confirmRubricContract(pending, {
          ...(selected.value === 'update-existing' ? { rubricPersistence: { kind: 'update-existing' as const, rubricId: candidate!.id } }
            : selected.value === 'save-new' ? { rubricPersistence: { kind: 'save-new' as const } } : {}),
        });
        this.#holdRubricResolution(controller, pending.conversationId, { kind: 'accepted', turn });
        current();
      }
      } catch (error) {
        current();
        if (!(error instanceof PendingInputReceiptError)) throw error;
        this.#mainView = { ...this.#mainView, busy: false, message: '上次操作结果尚待核对；不会重复执行。',
          choices: [{ id: 'rubric-resume', label: '核对上次操作' }] };
        await this.#publish(this.#mainView); return;
      }
      this.#pendingRubric = undefined;
      this.#deferredRubric = undefined;
      this.#pendingRubricNotice = undefined;
      this.#pendingRubricResolution = undefined;
      this.#mainView = { ...this.#mainView, choices: undefined, message: turn ? '开始执行…' : '已取消这次任务。', busy: !!turn };
      if (turn) this.#followTurn(turn); else await this.#publish(this.#mainView);
    }
  }

  #holdRubricResolution(controller: ConversationController<TerminalTurnOutcome>, conversationId: string,
    result: BeginReferencedUserTurnResult<TerminalTurnOutcome>): void {
    if (this.#abort.signal.aborted || this.#controller !== controller || controller.current.conversationId !== conversationId) return;
    this.#pendingRubricResolution = { controller, conversationId, result };
    this.#mainView = { ...this.#mainView, choices: [{ id: 'rubric-resume', label: '查看任务结果' }] };
  }

  #followTurn(turn: AcceptedTurn<TerminalTurnOutcome>, inputId?: string): void {
    const { conversationId, turnId, runId } = turn;
    this.#processSession.followLocal(conversationId, turnId, runId);
    // The controller already consumed the result, even for an early complete
    // notification. Waiting for send acceptance retains only this summary.
    const completion = turn.outcome;
    this.#state.activeTurnPromise = completion;
    this.#mainView = { ...this.#mainView, busy: true, message: turn.advancementContinuation ? '已作为当前任务的补充继续推进。' : undefined };
    void this.#publish(this.#mainView).catch(() => {});
    const settled = completion.then(async outcome => {
      this.#processSession.end(conversationId, turnId, runId);
      if (!outcome.bodyPending) {
        this.#outputProjection.end(conversationId, turnId, runId);
        await this.#outputProjection.drain();
      }
      if (this.#abort.signal.aborted) return;
      // The local waiter owns this terminal outcome; the controller suppresses
      // its duplicate observer notice. Keep the authoritative error visible,
      // bounded independently of the control frame and detached from its RPC.
      if (this.#controller?.current.conversationId !== conversationId) return;
      // 结果待确认由状态行的持续义务说明承载（直到 /resolve 关闭），这里不再写一次性说明
      this.#mainView = { ...this.#mainView, busy: false, message: outcome.reason === 'completed' || outcome.uncertain ? undefined : outcome.message };
      // 提议运行结束不是任务完成：显示“已提出推进”，草案就绪后由草案事件拉起确认面；起草结果先到时显示该结果
      if (outcome.control?.advancementProposal) {
        const stage = this.#proposalStage;
        this.#mainView = { ...this.#mainView, message: stage?.conversationId === conversationId && stage.turnId === turnId ? stage.message : outcome.message };
      }
      if (outcome.control?.handedOff) this.#mainView = { ...this.#mainView, message: '已提交任务交接；后续结果将在原对话中返回。' };
      else if (outcome.control?.navigation) {
        this.#invalidateConversation();
        try { await this.#ensureSessionBinding().navigate(outcome.control.navigation); }
        catch (error) { this.#mainView = { ...this.#mainView, title: this.#controller?.current.name ?? this.#mainView.title,
          message: `运行已结束；场景切换未完成：${error instanceof Error ? error.message.slice(0, 1024) : '请重新核对当前对话。'}` }; }
        if (outcome.control.conflict) this.#mainView = { ...this.#mainView, message: `本轮包含多个场景请求，已按最后一次确认处理。${this.#mainView.message ?? ''}` };
      }
      if (outcome.reason !== 'completed' && !outcome.uncertain && this.#mainView.message !== outcome.message) {
        this.#mainView = { ...this.#mainView, message: `${outcome.message}\n${this.#mainView.message ?? ''}` };
      }
      if (!this.#editor && !this.#selection) await this.#publish(this.#mainView);
    }).catch(async () => {
      if (!this.#abort.signal.aborted && this.#controller?.current.conversationId === conversationId) {
        this.#mainView = { ...this.#mainView, busy: false, message: '运行结果尚未确认；请重连后查看，不会自动重发。' };
        if (!this.#editor && !this.#selection) await this.#publish(this.#mainView);
      }
    }).finally(() => {
      if (this.#state.activeTurnPromise === settled) this.#state.activeTurnPromise = null;
      if (this.#activeTurn?.settled === settled) this.#activeTurn = undefined;
    });
    this.#state.activeTurnPromise = settled;
    this.#activeTurn = { conversationId, turnId, ...(runId ? { runId } : {}), ...(inputId ? { inputId } : {}), settled };
    void settled.catch(() => this.#close(70, 'terminal-outcome-undelivered'));
  }

  #configurationHeaderDetails(
    purpose: 'setup' | 'edit' = 'edit',
    config?: { readonly workspace?: { readonly root?: string } },
  ): readonly string[] {
    const local = purpose === 'edit' ? this.#resolvedLocalView : undefined;
    const runtimeWorkspace = local
      ? (local.workspaceRoot ?? local.workspaceLabel ?? (local.hostInfo ? '未绑定工作目录' : undefined))
      : undefined;
    const workspace = runtimeWorkspace
      ?? (config ? (config.workspace?.root ?? '未绑定工作目录') : '正在读取…');
    return [`工作目录    ${workspace}`, `配置        ${this.#configPath}`, '秘密存储    本机安全存储'];
  }

  async #edit(session: NodeConfigurationEditSession, title: string, sections: SectionId[], purpose: 'setup' | 'edit', runtime?: ConfigEditorRuntime) {
    this.#abort.signal.throwIfAborted();
    const [{ TerminalConfigurationEditor }, { ModelCatalogManager, ModelDiscoveryCache, discoverConnectionModels }] = await Promise.all([
      import('./configuration-editor.js'),
      import('@zhixing-ai/providers/configuration'),
    ]);
    this.#abort.signal.throwIfAborted();
    if (this.#editor) throw Error('terminal-editor-already-open');
    const catalogManager = new ModelCatalogManager({
      homeDir: this.home,
      networkProxy: session.initialConfig.network?.proxy,
    });
    await catalogManager.initialize();
    const discoveryCache = new ModelDiscoveryCache({ homeDir: this.home });
    const isHostConnected = () => this.#connection.getStatus().kind === 'connected';
    let latestCatalogStatus = catalogManager.status();
    if (isHostConnected()) {
      const hostStatus = await this.#management.modelCatalog({ action: 'status' }).catch(() => undefined);
      if (hostStatus) {
        latestCatalogStatus = hostStatus;
      }
    }
    const editorAbort = new AbortController();
    const onParentAbort = () => editorAbort.abort();
    this.#abort.signal.addEventListener('abort', onParentAbort, { once: true });
    // 打开配置页时触发非阻塞周期到期检查：连宿主时委托宿主单写协调器（关页不中断），无宿主首配由 N 本地执行（退页取消释放锁）
    if (isHostConnected()) {
      void this.#management
        .modelCatalog({ action: 'refresh', force: false })
        .then(async res => {
          latestCatalogStatus = res;
          if (res.changed) await catalogManager.initialize();
        })
        .catch(() => {});
    } else if (catalogManager.isRefreshDue()) {
      void catalogManager.checkIfDue({ signal: editorAbort.signal }).then(() => {
        latestCatalogStatus = catalogManager.status();
      }).catch(() => {});
    }
    const mergedRuntime: ConfigEditorRuntime = {
      ...runtime,
      modelCatalog: runtime?.modelCatalog ?? (() => catalogManager.port()),
      catalogStatus: runtime?.catalogStatus ?? (() => latestCatalogStatus),
      setCatalogAutoCheck: runtime?.setCatalogAutoCheck ?? (async enabled => {
        if (isHostConnected()) {
          const remote = await this.#management.modelCatalog({ action: 'set-auto-check', autoCheckEnabled: enabled });
          latestCatalogStatus = remote;
          return remote;
        }
        await catalogManager.setAutoCheckEnabled(enabled);
        latestCatalogStatus = catalogManager.status();
        return latestCatalogStatus;
      }),
      discoverModels: runtime?.discoverModels ?? (input => discoverConnectionModels({ ...input, cache: discoveryCache })),
      verifyModelGeneration: runtime?.verifyModelGeneration ?? (async input => {
        const { verifyModelGeneration } = await import('@zhixing-ai/providers');
        return verifyModelGeneration({ ...input, cache: discoveryCache });
      }),
      refreshModelCatalog: runtime?.refreshModelCatalog ?? (async signal => {
        if (isHostConnected()) {
          const remote = await this.#management.modelCatalog({ action: 'refresh', force: true });
          latestCatalogStatus = remote;
          await catalogManager.initialize();
          return {
            status: remote.lastStatus,
            changed: Boolean(remote.changed),
            activeRevision: remote.activeRevision,
            ...(remote.rootVersion !== undefined ? { rootVersion: remote.rootVersion } : {}),
            port: catalogManager.port(),
            ...(remote.lastError ? { error: remote.lastError } : {}),
            message: remote.message ?? `模型目录修订 ${remote.activeRevision}。`,
          };
        }
        const localRes = await catalogManager.refresh({ force: true, signal: signal ?? editorAbort.signal });
        latestCatalogStatus = catalogManager.status();
        return localRes;
      }),
    };
    const editor = new TerminalConfigurationEditor({ session, title, sections, purpose, runtime: mergedRuntime,
      headerDetails: this.#configurationHeaderDetails(purpose, session.initialConfig),
      publish: view => this.#publish(view) });
    this.#editor = editor;
    try { return await editor.run(); }
    finally {
      editorAbort.abort();
      this.#abort.signal.removeEventListener('abort', onParentAbort);
      catalogManager.stopAutoCheck();
      editor.dispose();
      if (this.#editor === editor) this.#editor = undefined;
    }
  }

  async #configuration(kind: 'config' | 'mcp'): Promise<void> {
    await this.#publish({ kind: 'configuration', title: kind === 'config' ? '配置' : 'MCP 管理', configurationHome: true,
      configurationControls: { canComplete: false, canBack: false, canCancel: false },
      chromeDetails: this.#configurationHeaderDetails('edit'), message: '正在读取本机配置…', busy: true });
    this.#abort.signal.throwIfAborted();
    const { editRuntimeConfiguration, prepareMcpConfiguration } = await import('../runtime/configuration-application.js');
    this.#abort.signal.throwIfAborted();
    const connected = this.#connection.getStatus().kind === 'connected';
    // 一次性探测在受管 runner 里加载 SDK 并建链：本进程首次加载 SDK 会同步卡住事件循环，超过 S 的确认期限即被关掉
    const { createTerminalMcpProbe } = kind === 'mcp' ? await import('./mcp-probe-runner.js') : { createTerminalMcpProbe: undefined };
    const mcp = kind === 'mcp' ? await prepareMcpConfiguration({ configPath: this.#configPath,
      createProbe: proxy => createTerminalMcpProbe!({ signal: this.#abort.signal, ...(proxy ? { proxy } : {}) }),
      readMcpStatusWire: async () => (await this.#management.serverInfoIfConnected())?.mcpServers ?? [],
      readMcpPending: async () => connected && this.#controller ? this.#management.mcpPending(this.#controller.current.conversationId) : [],
      llmComplete: (prompt, role, signal) => {
        if (!connected) return Promise.reject(Error('当前离线，依赖模型的解析暂不可用。'));
        return this.#management.llmComplete(prompt, role, signal);
      },
      llmConsume: (prompt, consume, role, signal) => {
        if (!connected) return Promise.reject(Error('当前离线，依赖模型的解析暂不可用。'));
        return this.#management.llmConsume(prompt, consume, role, signal);
      },
    }) : undefined;
    const result = await editRuntimeConfiguration({ zhixingHome: this.home, configPath: this.#configPath,
      secretStore: this.#secretStore,
      processIdentityResolver: this.#secretPlatform.processIdentityResolver,
      configurationRecords: this.#logging.bind(CONFIGURATION_LOG_SOURCE, { scope: 'storage' }), state: this.#state,
      ...(connected ? { readExtensions: () => this.#management.extensions(), readExtensionLocalSetup: () => this.#management.extensionLocalSetup(),
        applyExtensionConfiguration: (ids: readonly string[]) => { this.#abort.signal.throwIfAborted(); return this.#management.applyExtensionConfiguration(ids); },
        applyModelConfiguration: (input?: { readonly operationId?: string; readonly revokedSecretRefs?: readonly string[]; readonly abortConnectionIds?: readonly string[] }) => {
          this.#abort.signal.throwIfAborted();
          return this.#management.applyModelConfiguration(input);
        } } : {}),
      requestHostReload: options => this.#reload(options),
    }, { kind, edit: session => this.#edit(session, kind === 'config' ? '配置' : 'MCP 管理', kind === 'config' ? ['model', 'messaging'] : ['mcp'], 'edit', mcp?.runtime),
      mcpApplication: mcp?.mcpApplication });
    this.#abort.signal.throwIfAborted();
    let message = result.kind === 'cancelled'
      ? (result.recoveredEdit ? '上次接纳的配置修改已保存完成；本次编辑未保存新的内容。' : '已取消本次配置编辑。')
      : result.kind === 'non-tty' ? '配置编辑未完成。'
      : result.kind === 'mcp' ? result.result.message
      : result.kind === 'saved-pending'
        ? (result.stage === 'model'
            ? `配置已保存、待应用（已保留旧可用模型运行态）${result.reason ? `：${result.reason}` : '。'}`
            : `配置已保存，但消息通道尚未确认应用；重新打开配置可重试。${result.reason ? `（模型轮换提示：${result.reason}）` : ''}`)
      : result.kind === 'local-applied'
        ? (result.warning
            ? `配置已保存，本机变更已应用（轮换/解封提示：${result.warning}）。`
            : '配置已保存，本机变更已应用。')
      : '配置已保存并完成服务重载。';
    if (result.kind === 'reloaded' && (result.effects.reload.status === 'failed' || result.effects.reconcile.status === 'failed')) message = '配置已接纳，应用尚未完成；请重试连接，不要恢复旧快照。';
    if (result.kind === 'reloaded' && result.pendingChannels) message += '\n消息通道尚未确认应用；重新打开配置可重试。';
    const reconnected = this.#connection.getStatus().kind === 'connected';
    this.#resolvedLocalView = undefined;
    if (reconnected) await this.#localView.refresh();
    // 已结束、没有后续动作的结果（取消、已应用、已生效）持有凭据；未完成、待重试、连接不可用的说明照常保留
    const settled = reconnected && (result.kind === 'cancelled' || result.kind === 'local-applied'
      || (result.kind === 'mcp' && result.result.status === 'active')
      || (result.kind === 'reloaded' && result.effects.reload.status !== 'failed' && result.effects.reconcile.status !== 'failed' && !result.pendingChannels));
    const view: View = { ...this.#mainView, message, connected: reconnected, busy: false,
      connectionState: reconnected ? undefined : 'unavailable', choices: undefined };
    if (settled) this.#showResult(view); else this.#mainView = view;
    void this.#tasks?.refresh();
    await this.#publish(this.#mainView);
  }

  async #reload(options?: HostReloadOptions) {
    this.#abort.signal.throwIfAborted();
    const { reloadCoreHostAfterConfig, waitForReloadStatus } = await import('../runtime/configuration-application.js');
    this.#abort.signal.throwIfAborted();
    this.#invalidateAuxiliary();
    this.#holdNoticeDisplay();
    return reloadCoreHostAfterConfig({ options,
      requestDrainShutdown: () => this.#management.serverShutdown({ reason: 'config-reload', strategy: 'drain' }),
      reconnect: input => this.#connection.reconnect(input),
      prepareManagedServiceTurnover: async () => {
        this.#abort.signal.throwIfAborted();
        const { prepareCurrentManagedServiceConfigTurnover } = await import('../serve/managed-service-runtime.js');
        this.#abort.signal.throwIfAborted();
        return prepareCurrentManagedServiceConfigTurnover(undefined, this.home);
      },
      refresh: async () => {
        const status = await waitForReloadStatus(this.#management);
        this.#holdNoticeDisplay();
        this.#taskNotices?.resume();
        await this.#localView.refresh(); await this.#controller?.reattachActiveObserver();
        await this.#confirmations.refresh();
        await this.#tasks?.refresh();
        this.#catchUpSchedulerNotices();
        return status ? { channels: status.channels } : undefined;
      },
    }).finally(() => this.#resumeNoticeDisplay());
  }

  #skillsFailed(error: unknown): void {
    if (this.#abort.signal.aborted) return;
    recordTerminalFailure(this.#logging.records, error, 'terminal-skills-refresh-failed');
    this.#mainView = { ...this.#mainView, message: '技能命令刷新失败；原有命令和草稿保留。可打开 /skills 重试。' };
    if (!this.#editor && !this.#selection) void this.#publish(this.#mainView).catch(() => this.#close(70, 'terminal-skills-notice-undelivered'));
  }

  #ensureSkillsBinding(): Promise<SkillsBinding> {
    return this.#skillsBinding ??= (async () => {
      this.#abort.signal.throwIfAborted();
      const [{ SkillCatalogRpcClient }, { TerminalSkillCommands, terminalSkillCommandRoute }] = await Promise.all([
        import('@zhixing-ai/rpc/skill-catalog-client'), import('./skill-commands.js'),
      ]);
      this.#abort.signal.throwIfAborted();
      const client = new SkillCatalogRpcClient(this.#connection);
      const commands = new TerminalSkillCommands({ client, registry: this.#candidates.registry,
        onError: error => this.#skillsFailed(error), signal: this.#abort.signal });
      this.#skillCommands = commands;
      return { client, commands, route: (name: string) => terminalSkillCommandRoute(this.#candidates.registry, name) };
    })().catch(error => { this.#skillsBinding = undefined; throw error; });
  }

  async #commandRoute(name: string): Promise<{ readonly route: 'input' | 'local' }> {
    if (typeof name !== 'string' || !name.length || name.length > 480 || /\s/u.test(name)) throw Error('terminal-command-size');
    const definition = this.#candidates.registry.findByName(name);
    if (definition && definition.execution !== 'agent') return { route: 'local' };
    const binding = await this.#ensureSkillsBinding();
    await binding.commands.refresh();
    this.#abort.signal.throwIfAborted();
    return binding.route(name) ?? { route: 'local' };
  }

  async #showSkills(): Promise<void> {
    await this.#selectionFlow(async () => {
      this.#abort.signal.throwIfAborted();
      const [binding, { TerminalSkillsOwner }] = await Promise.all([this.#ensureSkillsBinding(), import('./skills.js')]);
      this.#abort.signal.throwIfAborted();
      const owner = new TerminalSkillsOwner({ client: binding.client, signal: this.#abort.signal,
        onFailure: (error, phase) => recordTerminalFailure(this.#logging.records, error, `terminal-skills-${phase}-failed`),
        refreshCommands: () => binding.commands.refresh(),
        publish: skills => this.#publish({ kind: 'skills', title: '技能管理', skills }) });
      this.#skills = owner;
      try { await owner.open(); }
      finally {
        owner.close(); if (this.#skills === owner) this.#skills = undefined;
        if (!this.#abort.signal.aborted) await this.#publish(this.#mainView);
      }
    });
  }

  #invalidateAuxiliary(): void {
    this.#sceneCreateAbort?.abort();
    this.#startupWatch = undefined;
    this.#activeModelRun = undefined; this.#modelSession = undefined;
    this.#information?.invalidate(); this.#modelCommand?.invalidate(); this.#tasks?.invalidate(); this.#taskNotices?.invalidate();
    this.#resumeNoticeDisplay();
  }

  #holdNoticeDisplay(): void {
    this.#resumeNoticeDisplay();
    this.#noticeDisplayReady = new Promise(resolve => { this.#releaseNoticeDisplay = resolve; });
  }

  /** 请宿主开始所选会话的消息无关准备：宿主只登记开始、立即返回，准备本身不在这条请求里等。 */
  async #prepareAfterUsable(conversationId: string): Promise<void> {
    const client = await this.#connection.getClient();
    await client.request('session.prepareAfterUsable', { conversationId });
  }

  #resumeNoticeDisplay(): void {
    this.#releaseNoticeDisplay?.();
    this.#releaseNoticeDisplay = undefined; this.#noticeDisplayReady = undefined;
  }

  async #waitNoticeDisplay(signal: AbortSignal): Promise<void> {
    const ready = this.#noticeDisplayReady;
    if (!ready || signal.aborted) return;
    let cancel!: () => void;
    try {
      await new Promise<void>(resolve => {
        cancel = resolve; signal.addEventListener('abort', cancel, { once: true });
        void ready.then(resolve);
        if (signal.aborted) resolve();
      });
    } finally { signal.removeEventListener('abort', cancel); }
  }

  /** 就绪后补读第一方定时通知：首次调用时才加载并接好实时触发，不在启动关键路径上；不等待。 */
  #catchUpSchedulerNotices(): void {
    if (this.#abort.signal.aborted || this.#closing) return;
    const binding = this.#schedulerNotices ??= (async () => {
      const [{ TerminalSchedulerNotices, schedulerNoticeProgressFile }, { RpcSchedulerFacade }] = await Promise.all([
        import('./scheduler-notices.js'), import('../runtime/rpc-scheduler-facade.js'),
      ]);
      this.#abort.signal.throwIfAborted();
      const scheduler = new RpcSchedulerFacade({ connection: this.#connection });
      return new TerminalSchedulerNotices({
        read: (after, skip, source) => scheduler.noticePage(after, skip, source), subscribe: arrived => scheduler.onNotice(arrived),
        // 展示进度归本机第一方终端，跨进程重开沿用；绑定 home 与通知源代际
        progress: schedulerNoticeProgressFile(joinPath(this.home, 'runtime', 'terminal-scheduler-notices.json')),
        show: message => this.#showSchedulerNotice(message), signal: this.#abort.signal,
        failed: error => recordTerminalFailure(this.#logging.records, error, 'terminal-scheduler-notice-failed'),
      });
    })();
    void binding.then(notices => notices.catchUp(), error => {
      if (this.#schedulerNotices === binding) this.#schedulerNotices = undefined;
      if (!this.#abort.signal.aborted) recordTerminalFailure(this.#logging.records, error, 'terminal-scheduler-notice-failed');
    });
  }

  /** 只有确实写入当前展示才算已显示；不在可显示状态（离线历史、换了对话或连接）时返回 false。 */
  async #showSchedulerNotice(message: string): Promise<boolean> {
    await this.#waitNoticeDisplay(this.#abort.signal);
    const controller = this.#controller, epoch = this.#conversationEpoch;
    let shown = false;
    const current = () => (shown = !this.#abort.signal.aborted && !this.#closing && !!controller && this.#controller === controller &&
      this.#conversationEpoch === epoch && this.#mainView.connected === true && !this.#history?.offline);
    if (!current()) return false;
    await this.#display.append({ blockId: `notice:${randomUUID()}`, role: 'notice', text: `定时任务 · ${message}`, contentOffset: 0, final: true }, false, current);
    if (!shown) return false;
    await this.#displayPage();
    return true;
  }

  #sendTaskStatus(): void {
    if (this.#abort.signal.aborted || this.#closing) return;
    this.#taskStatusDirty = true;
    if (this.#taskStatusSending) return;
    this.#taskStatusSending = (async () => {
      while (this.#taskStatusDirty && !this.#abort.signal.aborted) {
        this.#taskStatusDirty = false;
        await this.#toUi({ type: 'task-status', status: this.#taskStatus });
      }
    })().catch(() => this.#close(70, 'terminal-task-status-undelivered'))
      .finally(() => { this.#taskStatusSending = undefined; if (this.#taskStatusDirty) this.#sendTaskStatus(); });
  }

  #ensureTasksBinding(): Promise<void> {
    return this.#tasksBinding ??= (async () => {
      this.#abort.signal.throwIfAborted();
      const [{ TerminalTasks }, { TerminalTaskNotices }, { RpcSchedulerFacade }] = await Promise.all([
        import('./tasks.js'), import('./task-notices.js'), import('../runtime/rpc-scheduler-facade.js'),
      ]);
      this.#abort.signal.throwIfAborted();
      const scheduler = new RpcSchedulerFacade({ connection: this.#connection });
      this.#tasks = new TerminalTasks({
        controller: () => this.#mainView.connected ? this.#controller : undefined,
        conversation: this.#conversation, scheduler, signal: this.#abort.signal,
        choose: (view, options) => this.#choosePage(view, options),
        publish: async result => {
          const controller = this.#controller, id = controller?.current.conversationId, epoch = this.#conversationEpoch;
          const current = () => this.#controller === controller && controller?.current.conversationId === id &&
            this.#mainView.connected === true && this.#conversationEpoch === epoch && !this.#abort.signal.aborted;
          if (!current()) return;
          // 成功的任务操作是已结束的结果；失败与“暂未确认”照常保留
          const view = { ...this.#mainView, message: result.message };
          if (result.error) this.#mainView = view; else this.#showResult(view);
          await this.#publish(this.#mainView, current);
        },
        changed: summary => { this.#taskStatus = { ...this.#taskStatus, summary }; this.#sendTaskStatus(); },
      });
      this.#taskNotices = new TerminalTaskNotices({
        link: this.#connection, scheduler, signal: this.#abort.signal,
        watching: id => this.#controller?.isWatching(id) === true || this.#startupWatch === id,
        emit: async (notice, delivery) => {
          await this.#waitNoticeDisplay(delivery.signal);
          const current = () => delivery.isCurrent() && !this.#history?.offline &&
            (!notice.conversationId || this.#controller?.isWatching(notice.conversationId) === true || this.#startupWatch === notice.conversationId);
          if (!current()) return;
          await this.#display.append({ blockId: `notice:${randomUUID()}`, role: 'notice',
            text: `${notice.kind === 'schedule' ? '定时任务' : notice.kind === 'advancement' ? '任务推进' : '发布结果'} · ${notice.message}`, contentOffset: 0, final: true }, false, current);
          if (current()) await this.#displayPage();
        },
        gap: noticeGap => { this.#taskStatus = { ...this.#taskStatus, noticeGap }; this.#sendTaskStatus(); },
      });
    })().catch(error => { this.#tasksBinding = undefined; throw error; });
  }

  async #taskCommand(name: string, argument: string): Promise<void> {
    await this.#ensureTasksBinding();
    await this.#selectionFlow(async () => {
      try { await this.#tasks!.run(name, argument); }
      finally { if (!this.#abort.signal.aborted) await this.#publish(this.#mainView); }
    });
  }

  #ensureInformationBinding(): Promise<void> {
    return this.#informationBinding ??= (async () => {
      this.#abort.signal.throwIfAborted();
      const { TerminalInformationCommands } = await import('./information-commands.js');
      this.#abort.signal.throwIfAborted();
      this.#information = new TerminalInformationCommands({
        controller: () => this.#mainView.connected ? this.#controller : undefined,
        getPrimaryModel: () => this.#localView.primaryModel,
        logs: this.#management.logs(), signal: this.#abort.signal,
        choose: (view, options) => this.#choosePage(view, options),
        publish: async (result, scope) => {
          scope.assertCurrent();
          const view = { ...this.#mainView, message: result.message, ...(result.busy === undefined ? {} : { busy: result.busy }) };
          // 已完成的结果（压缩完成等）持有凭据；进行中与失败照常保留
          if (result.error || result.busy) this.#mainView = view; else this.#showResult(view);
          await this.#publish(this.#mainView, scope.isCurrent);
        },
      });
    })().catch(error => { this.#informationBinding = undefined; throw error; });
  }

  async #informationCommand(name: string, argument: string): Promise<void> {
    await this.#ensureInformationBinding();
    await this.#selectionFlow(async () => {
      try { await this.#information!.run(name, argument); }
      finally {
        if (!this.#abort.signal.aborted) {
          await this.#publish(this.#mainView);
        }
      }
    });
  }

  #ensureModelBinding(): Promise<void> {
    return this.#modelBinding ??= (async () => {
      this.#abort.signal.throwIfAborted();
      const [
        { TerminalModelCommand },
        { createLocalConfigurationApplication },
        { editRuntimeConfiguration },
        { projectRuntimeSecrets },
        {
          ModelCatalogManager,
          ModelDiscoveryCache,
          computeCredentialRevisionToken,
        },
      ] = await Promise.all([
        import('./model-command.js'),
        import('../serve/local-configuration-application.js'),
        import('../runtime/configuration-application.js'),
        import('../runtime/runtime-secret-projections.js'),
        import('@zhixing-ai/providers/configuration'),
      ]);
      this.#abort.signal.throwIfAborted();
      const discoveryCache = new ModelDiscoveryCache({ homeDir: this.home });
      const readConfiguration = async () => {
        const localCfg = createLocalConfigurationApplication({
          homeDir: this.home,
          configPath: this.#configPath,
          store: this.#secretStore,
          records: this.#logging.bind(CONFIGURATION_LOG_SOURCE, { scope: 'storage' }),
          processIdentityResolver: this.#secretPlatform.processIdentityResolver,
        });
        const { config, credentials } = await localCfg.read({ autoMigrate: true });
        return { config, credentials: projectRuntimeSecrets(credentials).providerCredentials };
      };
      this.#modelCommand = new TerminalModelCommand({
        controller: () => this.#mainView.connected ? this.#controller : undefined,
        conversation: this.#conversation,
        readConfiguration,
        saveModelConfiguration: async mutate => {
          const connected = this.#connection.getStatus().kind === 'connected';
          return editRuntimeConfiguration(
            {
              zhixingHome: this.home,
              configPath: this.#configPath,
              secretStore: this.#secretStore,
              processIdentityResolver: this.#secretPlatform.processIdentityResolver,
              configurationRecords: this.#logging.bind(CONFIGURATION_LOG_SOURCE, { scope: 'storage' }),
              state: this.#state,
              ...(connected
                ? {
                    applyModelConfiguration: (input?: {
                      readonly operationId?: string;
                      readonly revokedSecretRefs?: readonly string[];
                      readonly abortConnectionIds?: readonly string[];
                      readonly revokeOnly?: boolean;
                    }) => {
                      this.#abort.signal.throwIfAborted();
                      return this.#management.applyModelConfiguration(input);
                    },
                  }
                : {}),
              requestHostReload: options => this.#reload(options),
            },
            {
              kind: 'config',
              edit: async session => {
                const nextConfig = mutate(session.initialConfig);
                const result = { kind: 'completed' as const, config: nextConfig, credentials: session.initialCredentials };
                await session.writers.save(result);
                return result;
              },
            },
          );
        },
        readCatalog: async () => {
          const { config } = await readConfiguration();
          const manager = new ModelCatalogManager({
            homeDir: this.home,
            ...(config.network?.proxy ? { networkProxy: config.network.proxy } : {}),
          });
          await manager.initialize();
          return manager.port();
        },
        isHostConnected: () => this.#connection.getStatus().kind === 'connected',
        refreshCatalog: async (offlineSignal?: AbortSignal) => {
          if (this.#connection.getStatus().kind === 'connected') {
            // 宿主已接纳的目录刷新不因关页取消，由宿主在后台继续完成
            const remote = await this.#management.modelCatalog({ action: 'refresh', force: true });
            return {
              status: remote.lastStatus,
              changed: Boolean(remote.changed),
              activeRevision: remote.activeRevision,
              ...(remote.message ? { message: remote.message } : {}),
              ...(remote.lastError ? { error: remote.lastError } : {}),
            };
          }
          const { config } = await readConfiguration();
          const manager = new ModelCatalogManager({
            homeDir: this.home,
            ...(config.network?.proxy ? { networkProxy: config.network.proxy } : {}),
          });
          await manager.initialize();
          const combinedSignal = offlineSignal
            ? AbortSignal.any([this.#abort.signal, offlineSignal])
            : this.#abort.signal;
          const res = await manager.refresh({ force: true, signal: combinedSignal });
          return {
            status: res.status,
            changed: res.changed,
            activeRevision: res.activeRevision,
            ...(res.message ? { message: res.message } : {}),
            ...(res.error ? { error: res.error } : {}),
          };
        },
        readDiscoveryRecords: async (connectionId, connection, credentials) => {
          const secretValue =
            connection.auth.mode === 'api-key' || connection.auth.mode === 'header'
              ? credentials.modelSecrets?.[connection.auth.secretRef]?.value
              : undefined;
          const credRev = computeCredentialRevisionToken({
            authMode: connection.auth.mode,
            headerName: connection.auth.mode === 'header' ? connection.auth.headerName : undefined,
            secretValue,
          });
          const read = await discoveryCache.read({
            connectionId,
            endpoint: connection.endpoint,
            adapter: connection.adapter,
            credentialRevision: credRev,
          });
          if (!read || read.entry.status !== 'discovered') return undefined;
          return {
            models: read.entry.models,
            authoritativeNativeFacts: read.entry.authoritativeNativeFacts,
          };
        },
        choose: (view, options) => this.#chooseModelPage(view, options),
        publishNotice: async (message, isError) => {
          const view = { ...this.#mainView, message };
          if (isError) this.#mainView = view; else this.#showResult(view);
          await this.#publish(this.#mainView);
        },
        onChanged: async () => {
          await this.#localView.refresh();
        },
        signal: this.#abort.signal,
      });
    })().catch(error => { this.#modelBinding = undefined; throw error; });
  }

  #chooseModelPage(view: TerminalSelectionPage, options?: AbortSignal | TerminalSelectionOptions): Promise<TerminalSelectionResponse | undefined> {
    const session = this.#activeModelRun;
    if (!session) return Promise.resolve({ itemId: 'cancelled', cancelCause: 'aborted' });
    this.#modelSession = session;
    return this.#choosePage(view, options);
  }

  async #runModelCommand(argument: string): Promise<void> {
    await this.#ensureModelBinding();
    const session = {};
    this.#activeModelRun = session;
    await this.#selectionFlow(async () => {
      try { await this.#modelCommand!.run(argument); }
      finally {
        const owned = this.#activeModelRun === session || this.#modelSession === session;
        if (this.#activeModelRun === session) this.#activeModelRun = undefined;
        if (this.#modelSession === session) this.#modelSession = undefined;
        if (!this.#abort.signal.aborted && (owned || (!this.#startupAttempt && !this.#editor && !this.#selection && !this.#skills && !this.#presentingConfirmation && !this.#modelSession))) {
          if (this.#mainView.connected) await this.#localView.refresh().catch(() => {});
          await this.#publish(this.#mainView);
        }
      }
    });
  }

  #ensureDecisionBinding(): Promise<void> {
    return this.#decisionBinding ??= (async () => {
      this.#abort.signal.throwIfAborted();
      const [{ TerminalDecisionCommands }, { TerminalTrustCandidates }] = await Promise.all([
        import('./decision-commands.js'), import('./trust-candidates.js'),
      ]);
      this.#abort.signal.throwIfAborted();
      const controller = () => this.#mainView.connected ? this.#controller : undefined;
      this.#trustCandidates = new TerminalTrustCandidates({ controller, management: this.#management, signal: this.#abort.signal });
      this.#candidates.bindTrust(this.#trustCandidates);
      this.#decisionCommands = new TerminalDecisionCommands({ controller, management: this.#management, signal: this.#abort.signal,
        choose: (view, options) => this.#choosePage(view, options),
        publish: async result => {
          // 已结束的处理结果持有凭据；读取或操作失败照常保留
          const view = { ...this.#mainView, message: result.message };
          if (result.error) this.#mainView = view; else this.#showResult(view);
          await this.#publish(this.#mainView);
        },
        resumeRubric: async scope => { scope.assertCurrent(); await this.#resolveRubric(scope.assertCurrent); scope.assertCurrent(); },
      });
    })().catch(error => { this.#decisionBinding = undefined; throw error; });
  }

  async #decision(name: string, argument: string): Promise<void> {
    await this.#ensureDecisionBinding();
    await this.#selectionFlow(async () => {
      try { await this.#decisionCommands!.run(name, argument); }
      finally { if (!this.#abort.signal.aborted) await this.#publish(this.#mainView); }
    });
  }

  #invalidateConversation(): void {
    this.#processSession.reset();
    ++this.#conversationEpoch;
    // 换代：旧会话里尚未发出的交接帧作废，不补发
    this.#dropHandoff();
    this.#invalidateAuxiliary();
    this.#decisionCommands?.invalidate(); this.#trustCandidates?.invalidate(); this.#sessionCommands?.invalidate(); this.#candidates.close();
    const selection = this.#selection; this.#selection = undefined;
    if (selection) { selection.resolve({ itemId: 'cancelled', cancelCause: 'aborted' }); void this.#toUi({ type: 'invalidate', requestId: selection.id }).catch(() => {}); }
  }

  #deletedCurrent(): void {
    this.#invalidateConversation();
    this.#controller?.dispose(); this.#controller = undefined; this.#sessionCommands = undefined; this.#history = undefined;
    this.#mainView = { kind: 'conversation', title: '知行', message: '当前对话已删除，按 Enter 打开可用对话。',
      busy: false, connected: false, connectionState: 'unavailable' };
  }

  async #conversationChanged(advancement?: SessionAdvancementStateSnapshot): Promise<void> {
    const controller = this.#controller; if (!controller) return;
    this.#invalidateConversation();
    this.#holdNoticeDisplay();
    this.#pendingRubric = undefined; this.#deferredRubric = undefined; this.#pendingRubricNotice = undefined; this.#pendingRubricResolution = undefined;
    this.#stalledOperation = undefined;
    // 换对话不改变本终端的输入准入：已就绪就保持就绪；启动中、删除或断线时本来就不就绪，也不会因此取得
    const ready = this.#mainView.kind === 'conversation' && this.#mainView.readyForInput === true;
    this.#mainView = { kind: 'conversation', title: controller.current.name, busy: false, connected: true, ...(ready ? { readyForInput: true } : {}) };
    this.#taskNotices?.resume();
    await controller.reattachActiveObserver().finally(() => this.#resumeNoticeDisplay());
    await this.#localView.refresh();
    if (this.#controller !== controller || this.#abort.signal.aborted) return;
    void this.#tasks?.refresh();
    this.#catchUpSchedulerNotices();
    const draft = advancement?.pendingRubricDraft;
    if (advancement?.status === 'awaiting-rubric-confirmation' && draft) {
      this.#deferredRubric = boundedControlProjection({ kind: 'awaiting-rubric-confirmation', conversationId: controller.current.conversationId,
        turnId: draft.originalTurnId, advancementSessionId: advancement.advancementSessionId, rubricDraftId: draft.draftId }, 8192);
    }
    const stalled = stalledProposal(controller.current.conversationId, advancement);
    if (stalled) this.#mainView = { ...this.#mainView, message: advancementProposalStalledMessage(stalled.outcome), choices: stalledProposalChoices(undefined) };
    await this.#publish(this.#mainView);
    if (this.#deferredRubric) await this.#resolveRubric();
  }

  #ensureSessionBinding(): TerminalSessionCommands {
    if (!this.#sessionCommands) {
      this.#sessionCommands = new TerminalSessionCommands({
        controller: () => this.#mainView.connected ? this.#controller : undefined,
        workscene: this.#workscene, signal: this.#abort.signal, choose: view => this.#choosePage(view),
        activeTurn: () => this.#state.activeTurnPromise,
        changed: advancement => this.#conversationChanged(advancement),
        publish: async message => { this.#mainView = { ...this.#mainView, title: this.#controller?.current.name ?? this.#mainView.title, message }; await this.#publish(this.#mainView); },
        // 已结束的会话操作结果：持有凭据，下一次有效操作时撤回
        result: async message => { this.#showResult({ ...this.#mainView, title: this.#controller?.current.name ?? this.#mainView.title, message }); await this.#publish(this.#mainView); },
        createScene: (input, current) => this.#createScene(input, current),
        deleting: id => { this.#localDeletions.add(id); return () => this.#localDeletions.delete(id); },
        deletedCurrent: () => this.#deletedCurrent(),
      });
      this.#candidates.bindCommands(this.#sessionCommands.commands);
    }
    return this.#sessionCommands;
  }

  async #createScene(input: string, current: () => void): Promise<string | undefined> {
    const abort = new AbortController(); this.#sceneCreateAbort = abort;
    const signal = AbortSignal.any([abort.signal, this.#abort.signal]);
    try {
      await this.#publish({ kind: 'selection', title: '创建工作场景', requestId: 'workscene-preparing', busy: true, message: '正在准备工作场景；Ctrl+C 可取消。' });
      const created = await this.#createSceneInner(input, () => { signal.throwIfAborted(); current(); }, signal);
      if (created) current();
      return created;
    } catch (error) {
      if (signal.aborted && error === signal.reason) return;
      throw error;
    } finally {
      if (this.#sceneCreateAbort === abort) this.#sceneCreateAbort = undefined;
    }
  }

  /** 返回实际创建的场景名；取消或未创建时为空。 */
  async #createSceneInner(input: string, current: () => void, signal: AbortSignal): Promise<string | undefined> {
    current();
    const { runWorksceneCreateAssist, createWorksceneCreateSelectionRequest } = await import('../runtime/workscene-create-assist.js');
    current();
    const ask = async (title: string, prefill = '', label = '输入说明') => {
      // 单字段页：Enter 继续、Esc 取消；空的“继续”没有意义，留在页面说明（Esc 仍是取消）
      let value = prefill, error: string | undefined;
      for (;;) {
        current();
        const response = await this.#choosePage({ kind: 'selection', title: '创建工作场景', message: title,
          field: { id: 'scene-input', secret: false, label, value, ...(error ? { error } : {}) }, fieldSubmit: { id: 'submit', label: '继续' }, cancelLabel: '取消' }, signal);
        current();
        if (response?.itemId !== 'submit') return null;
        value = response.input?.trim() ?? '';
        if (value) break;
        error = '请填写后再继续。';
      }
      await this.#publish({ kind: 'selection', title: '创建工作场景', requestId: 'workscene-preparing', busy: true, message: '正在准备工作场景；Ctrl+C 可取消。' });
      return value;
    };
    const create = (name: string, active: AbortSignal) => {
      current();
      return this.#workscene.create(name, undefined, undefined, active);
    };
    const result = await runWorksceneCreateAssist(input, {
      listScenes: active => { current(); return this.#workscene.list(active); },
      complete: async (prompt, signal) => { current(); const result = await this.#management.llmComplete(prompt, 'main', signal); current(); return result; },
      create,
      createWithLocalWorkspace: async (name, absolutePath, active) => {
        const check = () => { active.throwIfAborted(); current(); };
        check();
        const { withLocalWorkspaceClient, createWorksceneFromLocalWorkspaceAuthorization, localWorkspaceUserError } = await import('../runtime/workspace-command.js');
        check();
        // 失败原因按用户可读说明回给创建助手（它据此告诉用户），诊断原文留在 cause 里
        return withLocalWorkspaceClient(workspace => { check(); return workspace.authorizeForControl(name, absolutePath, active); }, {
          result: async (workspace, credential) => {
            check(); if (!credential) throw Error('本机工作区授权缺少可恢复的消费凭据。');
            return createWorksceneFromLocalWorkspaceAuthorization(this.#workscene, name, workspace, credential, active);
          },
          recovered: async operations => {
            for (const operation of operations) {
              check();
              if (operation.controlWorkspace) await createWorksceneFromLocalWorkspaceAuthorization(this.#workscene, operation.target, operation.controlWorkspace, operation.credential, active);
            }
          },
          failure: async error => { throw error; },
        }, this.home, this.#logging).catch(error => { throw localWorkspaceUserError(error); });
      },
      confirm: async (proposal, ticket) => {
        current();
        const selected = await chooseTerminalSelection(createWorksceneCreateSelectionRequest(proposal), view =>
          this.#choosePage({ ...view, title: '创建工作场景', message: [view.title, view.message].filter(Boolean).join('\n') }, ticket));
        ticket.throwIfAborted();
        current();
        const accepted = selected?.kind === 'selected' && selected.value === 'create';
        if (accepted) await this.#publish({ kind: 'selection', title: '创建工作场景', requestId: 'workscene-preparing', busy: true, message: '正在创建工作场景；Ctrl+C 可取消。' });
        return accepted;
      },
      askUser: question => ask(question),
    }, signal);
    if (result.kind === 'created') return result.scene.name;
    if (result.kind !== 'fallback') return undefined;
    const name = await ask('智能创建暂不可用 · 输入场景名称', result.prefill, '场景名称');
    if (!name) return undefined;
    return (await create(name, signal)).name;
  }

  async #sessionCommand(name: string, argument: string): Promise<void> {
    await this.#selectionFlow(async () => {
      try { await this.#ensureSessionBinding().run(name, argument); }
      finally { if (!this.#abort.signal.aborted) await this.#publish(this.#mainView); }
    });
  }

  /** 受理后在后台执行的命令，请求等到它的交接帧真正送达（或判定失效、操作无可见结果而结束）才返回：
   *  界面以此结束“保持来源页”。不受理、立即关闭等不进后台的路径照旧立即返回。 */
  async #command(name: string, argument: string, token?: unknown): Promise<unknown> {
    // 令牌只用来在本实例内把交接帧对回这次提交：有限的十进制序号，不赋予任何权限
    if (token !== undefined && (typeof token !== 'string' || !/^[1-9][0-9]{0,15}$/u.test(token))) throw Error('terminal-command-handoff');
    // 新命令受理即撤下上一条操作结果：撤回帧在交接作用域之外先送达，就地字段与页面随后才到
    if (this.#result && typeof name === 'string' && this.#candidates.registry.findByName(name)) await this.#retractResultFrame();
    const handoff = new CommandHandoff(name, token);
    const outcome = await this.#commandScope.run(handoff, () => this.#dispatchCommand(name, argument)) as { accepted?: boolean } | undefined;
    if (outcome?.accepted && handoff.started && !handoff.settled) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([handoff.done, new Promise<void>(resolve => { timer = setTimeout(resolve, COMMAND_HANDOFF_WAIT_MS); timer.unref?.(); })]);
      clearTimeout(timer);
      if (!handoff.settled && !this.#abort.signal.aborted) {
        // 已受理、结果还没到界面：会话视图如实带上“仍在打开”，先送到界面再回复；结算时撤下。
        // 首帧写出时在发送循环里撤下（那一帧及之后都不带）；无结果结算（作废、无可见结果）时补发主视图去掉它
        this.#pendingCommand = handoff;
        handoff.onSettle = () => {
          if (this.#pendingCommand !== handoff) return;
          this.#pendingCommand = undefined;
          if (!this.#abort.signal.aborted) void this.#publish(this.#mainView).catch(() => {});
        };
        await this.#publish(this.#mainView).catch(() => {});
        return { ...outcome, pending: true };
      }
    }
    return outcome;
  }

  async #dispatchCommand(name: string, argument: string): Promise<unknown> {
    if (typeof name !== 'string' || typeof argument !== 'string' || name.length > 128 || argument.length > 8192) throw Error('terminal-command-size');
    const definition = this.#candidates.registry.findByName(name);
    if (!definition) {
      // 未知命令不是故障：说明原因、不受理，草稿留在输入框里供修改
      this.#mainView = { ...this.#mainView, message: `未知命令 /${Array.from(name).slice(0, 48).join('')}；可用 /help 查看当前支持的命令。` };
      void this.#publish(this.#mainView).catch(() => {});
      return { accepted: false };
    }
    name = definition.name;
    const handoff = this.#commandScope.getStore(); if (handoff) handoff.name = name;
    if (name === 'exit') {
      if (this.#controller?.current.mode.kind === 'workscene') this.#background(() => this.#sessionCommand(name, argument));
      else void this.#close(0, 'user-exit');
      return { accepted: true };
    }
    if (['new', 'name', 'clear', 'resume', 'work'].includes(name)) { this.#background(() => this.#sessionCommand(name, argument)); return { accepted: true }; }
    if (['tasklist', 'task', 'tasks'].includes(name)) { this.#background(() => this.#taskCommand(name, argument)); return { accepted: true }; }
    if (name === 'model') {
      this.#background(() => this.#runModelCommand(argument)); return { accepted: true };
    }
    if (['usage', 'context', 'compact'].includes(name) || (name === 'config' && argument.trim())) {
      this.#background(() => this.#informationCommand(name, argument)); return { accepted: true };
    }
    if (name === 'config' || name === 'mcp') { this.#background(() => this.#configuration(name)); return { accepted: true }; }
    if (name === 'status') { this.#background(() => this.#status()); return { accepted: true }; }
    if (name === 'stop') { this.#background(() => this.#stop()); return { accepted: true }; }
    if (name === 'skills') { this.#background(() => this.#showSkills()); return { accepted: true }; }
    if (['trust', 'security', 'advancement', 'resolve'].includes(name)) { this.#background(() => this.#decision(name, argument)); return { accepted: true }; }
    if (name === 'help') {
      this.#background(() => this.#selectionFlow(async () => {
        try {
          const { commandHelpSummary } = await import('./command-help.js');
          this.#abort.signal.throwIfAborted();
          await chooseTerminalSelection({ title: '命令帮助',
            summary: commandHelpSummary(this.#candidates.registry.list(this.#candidates.runtime())),
            options: [{ value: 'return', label: '返回输入', dismiss: true }],
          }, view => this.#choosePage(view));
        } finally { if (!this.#abort.signal.aborted) await this.#publish(this.#mainView); }
      }));
      return { accepted: true };
    }
    throw Error('命令不可用，请用 /help 查看当前支持的命令。');
  }

  async #stop(): Promise<void> {
    const status = await this.#management.serverInfoIfConnected();
    this.#abort.signal.throwIfAborted();
    const choice = await this.#selectionFlow(() => chooseTerminalSelection(createStopSelectionRequest(status), view => this.#choosePage(view)));
    if (!choice || choice.kind === 'cancelled' || choice.value === 'cancel') { await this.#publish(this.#mainView); return; }
    const strategy = shutdownStrategyForChoice(choice.value);
    const waitingMessage = strategy === 'drain'
      ? '正在等待当前运行完成后停止知行服务…'
      : strategy === 'cancel'
        ? '正在取消运行中的工作并停止知行服务…'
        : '正在安全停止知行服务…';
    this.#mainView = { ...this.#mainView, message: waitingMessage, choices: undefined };
    await this.#publish(this.#mainView);
    try {
      await this.#management.serverShutdown({ reason: 'user-stop', strategy, timeoutMs: 30_000 });
    } catch (error) {
      if (this.#abort.signal.aborted) return;
      const retrySameRequest = error instanceof RpcClientError &&
        typeof error.data === 'object' &&
        error.data !== null &&
        (error.data as { action?: unknown }).action === 'retry-same-request';
      if (retrySameRequest) {
        const suffix = strategy === 'drain'
          ? '当前运行继续进行，完成后可再次执行 /stop 继续停止。'
          : '可查看 /status 或再次执行 /stop 继续同一次安全停止。';
        this.#mainView = { ...this.#mainView, message: `${error.message}；${suffix}` };
        if (!this.#editor && !this.#selection) await this.#publish(this.#mainView);
        return;
      }
      if (
        error instanceof RpcClientClosedError ||
        (error instanceof RpcRequestInterruptedError && error.stage === 'waiting-receipt')
      ) {
        recordTerminalFailure(this.#logging.records, error, 'terminal-stop-outcome-uncertain');
        this.#mainView = {
          ...this.#mainView,
          message: '停止请求结果尚未确认（连接中断或响应超时），服务可能仍在安全收尾；请按 Enter 或用 /status 核对状态，需要时再次执行 /stop 续办。',
        };
        if (!this.#editor && !this.#selection) await this.#publish(this.#mainView);
        return;
      }
      recordTerminalFailure(this.#logging.records, error, 'terminal-stop-failed');
      this.#mainView = {
        ...this.#mainView,
        message: `停止未完成：${error instanceof Error ? error.message.slice(0, 2048) : '请查看 /status 或稍后重试。'}`,
      };
      if (!this.#editor && !this.#selection) await this.#publish(this.#mainView);
      return;
    }
    const active = this.#state.activeTurnPromise;
    if (strategy === 'drain' && active) {
      await Promise.race([
        active.catch(() => {}),
        new Promise<void>(resolve => setTimeout(resolve, 1_000)),
      ]);
    }
    void this.#close(0, 'user-stop');
  }

  async #status(): Promise<void> {
    const controller = this.#controller, epoch = this.#conversationEpoch;
    const status = await this.#management.serverInfoIfConnected();
    if (this.#abort.signal.aborted || this.#controller !== controller || this.#conversationEpoch !== epoch) return;
    const { serverStatusSummary } = await import('../runtime/server-status-presentation.js');
    await this.#localView.refresh();
    if (this.#abort.signal.aborted || this.#controller !== controller || this.#conversationEpoch !== epoch) return;
    const current = controller?.current;
    const name = current?.mode.kind === 'workscene' ? `${current.name}（工作场景：${current.mode.sceneName}）` : current?.name ?? '当前对话';
    await this.#selectionFlow(async () => {
      try {
        await chooseTerminalSelection({ id: 'server-status', title: '运行状态',
          summary: serverStatusSummary(name, this.#localView.primaryModel, this.#localView.networkProxy, status),
          options: [{ value: 'return', label: '返回输入', dismiss: true }],
        }, view => this.#choosePage(view));
      } finally { if (!this.#abort.signal.aborted) await this.#publish(this.#mainView); }
    });
  }

  #output(event: AgentYield, source: ConversationOutputSource): void {
    if (this.#history?.offline || this.#abort.signal.aborted) return;
    this.#outputProjection.accept(event, source);
  }

  #drainConfirmations(): void {
    if (this.#presentingConfirmation || this.#confirmationBlocked || this.#selectionDepth || this.#editor || this.#skills || this.#selection || !this.#mainView.connected || this.#abort.signal.aborted || !this.#pendingConfirmations.size) return;
    this.#presentingConfirmation = true;
    void (async () => {
      while (this.#pendingConfirmations.size && !this.#abort.signal.aborted) {
        const id = this.#pendingConfirmations.values().next().value!;
        const current = { id, invalid: false }; this.#confirmation = current;
        const projection = await this.#confirmations.readPending(id, projectTerminalConfirmation);
        if (!projection || current.invalid) { this.#pendingConfirmations.delete(id); continue; }
        const decision = await resolveTerminalConfirmation(projection, async view => {
          if (current.invalid || this.#abort.signal.aborted) return;
          return this.#choosePage(view);
        });
        if (!current.invalid && !this.#abort.signal.aborted) this.#confirmations.resolve(id, decision);
        this.#pendingConfirmations.delete(id);
      }
    })().catch(() => {
      this.#confirmationBlocked = true;
      this.#mainView = { ...this.#mainView, message: '确认页面暂不可用；未允许此操作。可以重新核对、中止当前工作或退出。',
        choices: [{ id: 'confirmation-retry', label: '重新核对待处理确认' }] };
    }).finally(() => {
      this.#confirmation = undefined; this.#presentingConfirmation = false;
      if (!this.#abort.signal.aborted) void this.#publish(this.#mainView).catch(() => this.#close(70, 'terminal-confirmation-undelivered'));
    });
  }

  /** 写入一条操作结果并持有它的凭据（写入点声明它已结束、没有后续动作） */
  #showResult(view: View): void {
    this.#writingResult = true;
    try { this.#mainView = view; } finally { this.#writingResult = false; }
    this.#result = view.message ? {} : undefined;
  }

  /** 撤回仍在显示的操作结果；返回是否撤回了。凭据已因普通写入失效时什么都不做 */
  #retractResult(): boolean {
    if (!this.#result) return false;
    this.#result = undefined;
    this.#mainView = { ...this.#mainView, message: undefined };
    return true;
  }

  /** 撤回并把撤回后的主视图作为普通帧送达（在命令交接作用域之外），之后的页面或候选结果才到 */
  async #retractResultFrame(): Promise<void> {
    if (this.#retractResult()) await this.#commandScope.exit(() => this.#publish(this.#mainView)).catch(() => {});
  }

  #publish(view: View, current?: () => boolean): Promise<void> {
    if (this.#abort.signal.aborted) return Promise.reject(Error('terminal-application-closed'));
    // 命令作用域内尚未出帧的第一次发布即交接帧；它若当场无效（过期或不属于当前前台），交接随即结算，不补发
    const scope = this.#commandScope.getStore();
    const handoff = scope && !scope.framed && !scope.settled ? scope : undefined;
    if (current && !current()) { handoff?.settle(); return Promise.resolve(); }
    if (!this.#ownsPage(view)) { handoff?.settle(); return Promise.resolve(); }
    // 启动未结束时，选会话/首屏历史/恢复进度等任何会话页更新都保持启动态；已声明的连接态（如不可用）照原样
    const starting = this.#startupAttempt !== undefined && view.kind === 'conversation' && !view.connectionState;
    const entry = { view: { ...view, ...(starting ? { connectionState: 'starting' as const } : {}), conversationId: view.conversationId ?? this.#controller?.current.conversationId,
      environment: view.kind === 'conversation' && this.#resolvedLocalView ? terminalEnvironment(this.#resolvedLocalView) : undefined }, current };
    if (handoff) {
      // 交接帧单独保留到真正写出：比它早排队、尚未发出的帧已被它取代；比它晚的照常进 #nextView 合并、排在它之后
      handoff.framed = true; this.#dropHandoff(); this.#handoffFrame = { scope: handoff, ...entry }; this.#nextView = undefined;
    } else this.#nextView = entry;
    if (!this.#publishing) this.#publishing = (async () => {
      while ((this.#handoffFrame || this.#nextView) && !this.#abort.signal.aborted) {
        const frame = this.#handoffFrame; this.#handoffFrame = undefined;
        const next = frame ?? this.#nextView!; if (!frame) this.#nextView = undefined;
        if ((next.current && !next.current()) || !this.#ownsPage(next.view)) { frame?.scope.settle(); continue; }
        // 视图声明它要显示的正文代次，送达时按当前历史范围取（不进 mainView 与返回快照）：同一会话、同一代次的正文才显示
        const history = this.#history;
        const reading = history && history.conversationId === next.view.conversationId ? { conversationId: history.conversationId, generation: history.generation } : undefined;
        // 仍在打开的命令：它自己的首帧就是结果，这一帧及之后不再带“正在打开”；其余会话视图如实带上
        if (frame && this.#pendingCommand === frame.scope) this.#pendingCommand = undefined;
        const pending = next.view.kind === 'conversation' && this.#pendingCommand ? { commandPending: this.#pendingCommand.name } : {};
        // 已通过准入的命令，它的交接帧回显提交令牌：界面在这一帧上完成那次提交的收尾。
        // 被拒绝、未知命令（未进后台）与作用域外的视图都不带；只加在这次写出的消息上，不进 mainView，后续刷新不带
        const handoff = frame?.scope.started && frame.scope.token ? { handoff: frame.scope.token } : {};
        // 交接帧写出（或写出失败）即结算：失败时它已离开保留槽，不能指望收尾再结算
        try { await this.#toUi({ type: 'view', view: { ...next.view, displayGap: this.#displayHadGap, displayPaused: this.#displayUnavailable, generation: ++this.#generation, ...(reading ? { reading } : {}), ...pending, ...handoff } }); }
        finally { frame?.scope.settle(); }
      }
    })().finally(() => {
      this.#publishing = undefined;
      // 关闭中止了发送：未发出的交接帧作废并结算，界面随之结束保持
      this.#dropHandoff();
      if (view.kind === 'conversation') this.#drainConfirmations();
    });
    return this.#publishing;
  }

  /** 作废尚未发出的交接帧（换代、关闭）：不补发过期画面，交接结算 */
  #dropHandoff(): void {
    const frame = this.#handoffFrame; this.#handoffFrame = undefined; frame?.scope.settle();
  }

  #ownsPage(view: View): boolean {
    // History/process work may finish after a foreground page has opened.
    // Keep its main-view state, but never replace that page or its input target.
    if (this.#selection && view.requestId !== this.#selection.id) return false;
    if (this.#presentingConfirmation && view.kind !== 'confirmation') return false;
    if (this.#editor && view.kind !== 'configuration') return false;
    if (this.#skills && view.kind !== 'skills') return false;
    if (this.#modelSession && view.kind !== 'selection' && view.kind !== 'confirmation' && view.kind !== 'recovery') return false;
    return true;
  }

  #close(code: number, reason: string, notify = true): Promise<void> {
    if (this.#closing) return this.#closing;
    let resolveClosing!: () => void;
    this.#closing = new Promise(resolve => { resolveClosing = resolve; });
    this.#channel.beginClose();
    this.#closeDeadline = terminalCloseDeadline(this.#closeDeadline);
    this.#activeModelRun = undefined; this.#modelSession = undefined;
    this.#taskNotices?.dispose(); this.#tasks?.dispose(); this.#information?.dispose(); this.#modelCommand?.dispose();
    void this.#schedulerNotices?.then(notices => notices.dispose(), () => {});
    this.#resumeNoticeDisplay();
    this.#abort.abort(); this.#decisionCommands?.invalidate(); this.#trustCandidates?.invalidate(); this.#skills?.close(); this.#skillCommands?.dispose(); this.#hosts.close(); this.#candidates.close(); this.#editor?.dispose(); this.#selection?.resolve({ itemId: 'cancelled', cancelCause: 'aborted' }); this.#selection = undefined;
    void (async () => {
      // A failed control lane cannot report its own exit. Closing the existing
      // transport immediately lets S start its shared finite recovery deadline
      // while this owner still attempts ordinary cleanup.
      const notified = notify && this.transport.connected ? this.#channel.send({ type: 'exit', code, reason, deadline: this.#closeDeadline }) : undefined;
      void notified?.catch(() => this.transport.close());
      this.#controller?.dispose();
      this.#processSession.reset();
      this.#confirmations.dispose(); this.#pendingConfirmations.clear();
      await this.#connection.dispose();
      await this.#clipboard.close();
      await this.#operation?.catch(() => {});
      await this.#historyRead?.catch(() => {});
      await this.#offlineReader?.reader.close(); this.#offlineReader = undefined;
      this.#historyParser.close();
      await this.#outputProjection.close();
      await this.#display.close();
      await this.#inputHistoryReader.close();
      await this.#inputs.close(); this.#materials.clearAll();
      await this.#files.close(terminalWriterDeadline(this.#closeDeadline));
      this.#displayReplay.close(); await this.#displayReplayReader?.reader.close(); this.#displayReplayReader = undefined;
      await this.#logging.finish(code === 0 ? 'success' : 'failure', reason,
        Math.max(0, terminalWriterDeadline(this.#closeDeadline) - Date.now() - TERMINAL_LOG_EXIT_RESERVE_MS));
      await notified;
      await this.#channel.closeAfterReceived();
      this.transport.removeListener('message', this.#message);
      this.transport.removeListener('disconnect', this.#disconnected); process.removeListener('SIGINT', this.#interrupted); process.removeListener('SIGTERM', this.#interrupted);
      process.removeListener('uncaughtException', this.#uncaught); process.removeListener('unhandledRejection', this.#uncaught);
      this.transport.close();
      process.exitCode = code;
    })().catch(() => { process.exitCode = 71; this.#channel.close(); this.transport.close(); }).finally(() => { resolveClosing(); this.#resolve(); });
    return this.#closing;
  }
}
