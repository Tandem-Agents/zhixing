/**
 * ServerContext — 服务运行时共享上下文
 *
 * 持有网关所需共享状态：配置、auth token、启动时间与有限产品 API 等。
 * 通过显式传递（而不是单例）保持可测试性。
 */

import type {
  ChannelStatus,
  HttpHandler,
} from "@zhixing-ai/core/channels";
import type { ForegroundActivityPort } from "@zhixing-ai/core/resources";
import type {
  ConfirmationDecision,
  ConfirmationRequest,
} from "@zhixing-ai/core/confirmation";
import type {
  AuthorityDeliveryStats,
  DeliveryStatusNotice,
} from "@zhixing-ai/core/delivery";
import type { ProductApiDispatcher } from "@zhixing-ai/core/product-api";
import type { ProgramConversationApplication } from "@zhixing-ai/core/conversation/application";
import type { BackupRecoveryPublicStatus } from "@zhixing-ai/core/backup-recovery/application";
import type {
  ConversationStatusNotice,
  ExplicitEnvironmentSelection,
  ExecutionStatusNotice,
  FinalFrame,
  JobStatusNotice,
  PublishResultNotice,
  SchedulerUserNotice,
} from "@zhixing-ai/core/contracts";
import type {
  AgentEventMap,
  PostTurnControlOutcome,
  TurnContext,
  UserTurnInput,
} from "@zhixing-ai/core/types";
import type {
  SessionActivityBroadcast,
  SessionBroadcast,
} from "@zhixing-ai/rpc/session-broadcast";
import type { ServerConfig } from "./types.js";
import type { ManagedHostPublicStatus } from "./managed-host-status.js";
import type { RpcSurfaceRegistry } from "./rpc/surface-identity.js";

export type ServerShutdownStrategy = "immediate" | "drain" | "cancel";

export interface LifecycleShutdownAdapter {
  prepare(input: {
    readonly requestId: string;
    readonly reason: string;
    readonly strategy: ServerShutdownStrategy;
    readonly timeoutMs: number;
  }): Promise<{
    readonly requestId: string;
    readonly phase: "ready-to-stop";
    readonly strategy: ServerShutdownStrategy;
  }>;
}


/**
 * 第一方权威 RPC 的窄覆盖点。非当前锚点宿主只转发冻结的有限方法集；
 * 方法仍须存在于 canonical RPC registry，认证与 wire 分发仍由 server 拥有。
 */
export interface FirstPartyConversationRpcRouter {
  dispatch(input: {
    readonly method: string;
    readonly params: unknown;
    readonly connection: {
      readonly id: number;
      readonly closed: boolean;
      readonly authenticated: boolean;
      readonly loopback: boolean;
      readonly clientInfo?: { readonly id?: string; readonly version?: string };
      readonly surfacePrincipal?: string;
      readonly surfaceGeneration?: number;
      notify(method: string, params: unknown): void;
      onClose(handler: () => void): () => void;
    };
    /** Executes this same registered method locally without re-entering the ingress router. */
    readonly dispatchCanonical: () => Promise<unknown>;
  }): Promise<
    | { readonly handled: false }
    | { readonly handled: true; readonly result: unknown }
  >;
}

/** Canonical server method surface reused by the authenticated mesh relay. */
export interface CanonicalFirstPartyConversationSurface {
  dispatch(input: {
    readonly method: string;
    readonly params: unknown;
    readonly connection: import("./rpc/connection.js").RpcConnection;
  }): Promise<unknown>;
}

/** Server's finite Conversation demand; it never exposes an owner object or session. */
export interface ServerConversationBinding {
  usesDurableTurnProtocol(): boolean;
  has(conversationId: string): boolean;
  addObserver(
    conversationId: string,
    connectionId: string,
    options?: Readonly<{ allowInactive?: boolean }>,
  ): boolean;
  removeObserver(conversationId: string, connectionId: string): void;
  getObserverConnectionIds(conversationId: string): ReadonlySet<string>;
  drainLifecycleDiagnostics(
    conversationId: string,
  ): readonly AgentEventMap["lifecycle:warning"][];
  setBusy(conversationId: string, busy: boolean): void;
  findDurableInteractionOutcome(
    conversationId: string,
    requestId: string,
  ): Promise<
    | Readonly<{ t: "answered"; decisionDigest: string }>
    | Readonly<{ t: "closed" }>
    | undefined
  >;
  executeTurn(input: Readonly<{
    conversationId: string;
    userInput: UserTurnInput;
    turnId: string;
    abortSignal: AbortSignal;
    turnContext: TurnContext;
    surfacePrincipal: string;
    environment?: ExplicitEnvironmentSelection;
    notify(method: string, params: unknown): void;
    onPostTurnControlIntent(control: PostTurnControlOutcome): void;
  }>): Promise<void>;
  list(): readonly Readonly<{
    conversationId: string;
    busy: boolean;
    pendingCount: number;
  }>[];
  durablePrincipal(input: Readonly<{
    surfacePrincipal: string;
    connectionId: string;
  }>): Readonly<{
    surfacePrincipal: string;
    deviceId: string;
    connectionId: string;
  }>;
  removeObserverFromAll(connectionId: string): void;
  disposeAll(): Promise<void>;
}

export interface ServerConfirmationPendingEntry {
  readonly request: ConfirmationRequest;
  readonly conversationId?: string;
}

/** Confirmation RPC's finite pending-query/resolve demand. */
export interface ServerConfirmationBinding {
  continuationSource?(entry: ServerConfirmationPendingEntry): Promise<{ conversationId: string; surfacePrincipal: string } | undefined>;
  listPending(): readonly ServerConfirmationPendingEntry[];
  findPending(requestId: string): ServerConfirmationPendingEntry | undefined;
  resolve(requestId: string, decision: ConfirmationDecision): Promise<boolean>;
}

/** Runtime status/history ports for server.info and session.statusHistory. */
export interface ServerInfoRuntimeBinding {
  readonly readToolOutput?: (
    request: import("@zhixing-ai/core/contracts").ToolOutputRequest,
  ) => Promise<import("@zhixing-ai/core/contracts").ToolOutputView>;
  readonly openFirstPartyFinality?: (input: {
    readonly lastSeen: readonly {
      readonly subject:
        | {
            readonly execution: "conversation";
            readonly conversationId: string;
            readonly runId: string;
          }
        | {
            readonly execution: "job";
            readonly taskId: string;
            readonly jobRunId: string;
          }
        | { readonly execution: "delivery"; readonly itemId: string };
      readonly afterStatusRevision: number;
    }[];
    readonly onStatus: (
      notice: ExecutionStatusNotice,
    ) => void | Promise<void>;
    readonly onResyncRequired?: (error: Error) => void;
  }) => Promise<{
    readonly next: readonly {
      readonly subject:
        | {
            readonly execution: "conversation";
            readonly conversationId: string;
            readonly runId: string;
          }
        | {
            readonly execution: "job";
            readonly taskId: string;
            readonly jobRunId: string;
          }
        | { readonly execution: "delivery"; readonly itemId: string };
      readonly afterStatusRevision: number;
    }[];
    close(): void;
  }>;
  /** 按状态的投递计数，读投影里固定个数的计数行。 */
  readonly deliveryStats?: () => Promise<AuthorityDeliveryStats>;
  /** 按主体精确补读：只读给出的条目各自修订号之后的那一段，next 是处理完之后的游标。 */
  readonly deliveryStatus?: (
    cursors: readonly { readonly itemId: string; readonly afterStatusRevision: number }[],
  ) => Promise<{
    readonly notices: readonly DeliveryStatusNotice[];
    readonly next: readonly { readonly itemId: string; readonly afterStatusRevision: number }[];
  }>;
  /** 全局发现的一页：不透明游标绑定来源，来源变了从头读并标明 reset；没有投递能力时为 undefined。 */
  readonly deliveryNotices?: (after: string | undefined) => Promise<{
    readonly notices: readonly DeliveryStatusNotice[];
    readonly next: string;
    readonly more: boolean;
    readonly reset: boolean;
  } | undefined>;
  /**
   * 当前 uncertain 条目各自最新的通知：沿 uncertain 目录的有限一页，不透明游标续读，来源变了从头读并标明
   * reset；没有投递能力时为 undefined。
   */
  readonly deliveryUncertain?: (after: string | undefined) => Promise<{
    readonly notices: readonly DeliveryStatusNotice[];
    readonly next: string;
    readonly more: boolean;
    readonly reset: boolean;
  } | undefined>;
  readonly conversationStatus?: (
    after: readonly {
      readonly conversationId: string;
      readonly runId: string;
      readonly afterStatusRevision: number;
    }[],
  ) => Promise<{
    readonly notices: readonly ConversationStatusNotice[];
    readonly next: readonly {
      readonly conversationId: string;
      readonly runId: string;
      readonly afterStatusRevision: number;
    }[];
  }>;
  readonly conversationRecovery?: (request: import('@zhixing-ai/core/contracts').ConversationRecoveryRequest) => Promise<import('@zhixing-ai/core/contracts').ConversationRecoveryPage>;
  readonly jobStatus?: (
    after: readonly {
      readonly taskId: string;
      readonly jobRunId: string;
      readonly afterStatusRevision: number;
    }[],
  ) => Promise<{
    readonly notices: readonly JobStatusNotice[];
    readonly next: readonly {
      readonly taskId: string;
      readonly jobRunId: string;
      readonly afterStatusRevision: number;
    }[];
  }>;
  readonly schedulerNotices?: (afterRevision: number, skip?: number, cursorSource?: string) => Promise<{
    readonly notices: readonly SchedulerUserNotice[];
    readonly nextRevision: number;
    /** 同一信封里已给出的条数，续读时原样带回。 */
    readonly nextSkip?: number;
    /** 源端有界分页：还有下一页。 */
    readonly more?: boolean;
    /** 通知源代际；调度源尚未就绪时缺省。 */
    readonly source?: string;
    /** 请求游标属于另一代：本页是这一代从起点读的结果。 */
    readonly reset?: true;
  }>;
}

export interface ServerContext {
  /** 配置（不可变；config.port 是请求的端口，实际端口见 listenAddr） */
  readonly config: ServerConfig;
  /** Server 包版本号 */
  readonly version: string;
  /** 启动时间戳（ms） */
  readonly startedAt: number;
  /** 共享 token（auth 验证用）。由 ServerOrchestrator 注入 */
  readonly token: string;
  /** Conversation handlers 的有限、构造期只读 binding。 */
  conversation?: ServerConversationBinding;
  /** Host 组合的传输无关 Product API。不传则相应产品 API 不可用。 */
  productApi?: ProductApiDispatcher;
  /** 宿主装配信息(server.info 的运维字段:工作区 / 日志路径)。 */
  hostInfo?: { workspace?: string; logPath?: string };
  /** 公开的本机运行状态；只允许稳定产品语言和有限动作。 */
  managedHostPublicStatus?: () => ManagedHostPublicStatus | Promise<ManagedHostPublicStatus>;
  /** 用户级恢复备份状态；不暴露 root、日志水位或摘要。 */
  recoveryBackupStatus?: () => Promise<BackupRecoveryPublicStatus>;
  /**
   * MCP 连接状态快照(server.info 扩展字段,/mcp 状态显示的数据面)。
   * 结构与 MCP hub 的 serverStatuses 兼容(server 不依赖 mcp 包,结构形声明)。
   */
  mcpStatuses?: () => Array<{
    serverId: string;
    transport: string;
    status: string;
    toolCount: number;
    error?: string;
  }>;
  /** 结构化 MCP 连接状态（含可选白名单 `failure?: McpPublicFailure`），供 `mcp.statusV2` 消费。 */
  mcpStatusesV2?: () => readonly import("@zhixing-ai/core/mcp-management").McpManagementServerStatusV2[];
  /**
   * 轻推理通道(llm.complete 执行体,仅可信面)——/mcp 接入向导等管理流程
   * 的单发文本调用。装配方注入(如 ephemeral runtime 的 callText)。
   */
  llmComplete?: (prompt: string, role?: "main" | "light", options?: { abortSignal: AbortSignal }) => Promise<string>;
  /** 当前连接数(startServer 回填,server.info 用)。 */
  connectionCount?: () => number;
  /** Stable first-party RPC surface identity registry. */
  rpcSurfaces?: RpcSurfaceRegistry;
  /**
   * 向全部已认证连接广播(startServer 回填)——全局域变更通知用
   * (如 skill.changed);会话域推送走 sessionBroadcast(observer 名册)。
   */
  broadcastAll?: (method: string, params: unknown) => void;
  /** 通道运行状态的有限只读快照（不传则不启用通道功能）。 */
  channelStatuses?: () => readonly Readonly<ChannelStatus>[];
  /** Pre-server channel callback routes, keyed by exact path. */
  channelHttpRoutes?: ReadonlyMap<string, HttpHandler>;
  /** 远程确认的有限 pending-query/resolve binding。 */
  confirmation?: ServerConfirmationBinding;
  /** server.info 唯一消费的运行状态与 finality 查询。 */
  readonly serverInfoRuntime?: ServerInfoRuntimeBinding;
  /** session.subscribe 在 observer 建立后回放的 Conversation final history。 */
  readonly conversationFinalHistory?: (
    conversationId: string,
    afterCommitRevision: number,
  ) => Promise<readonly {
    readonly frame: FinalFrame;
    readonly publishResults: readonly PublishResultNotice[];
  }[]>;
  /** 宿主模型窄生效回调：仅本机回环管理面触发，宿主从本地配置与 SecretStore 重读并原子换代。 */
  applyModelConfiguration?: (input: {
    readonly operationId?: string;
    readonly revokedSecretRefs?: readonly string[];
    readonly abortConnectionIds?: readonly string[];
    readonly revokeOnly?: boolean;
  }) => Promise<{
    readonly applied: boolean;
    readonly revision: string;
    readonly reason?: string;
    readonly deduplicated?: true;
    readonly abortedCalls?: number;
    readonly rotationWarning?: string;
  }>;
  /** 宿主单写模型目录管理入口（仅本机回环可信面调用：查询状态 / 刷新可信源 / 切换自动检查）。 */
  modelCatalog?: (input: {
    readonly action: "status" | "refresh" | "set-auto-check";
    readonly force?: boolean;
    readonly autoCheckEnabled?: boolean;
  }) => Promise<{
    readonly source: "bundled" | "trusted-remote" | "recovered-previous";
    readonly activeRevision: string;
    readonly publishedAt: string;
    readonly autoCheckEnabled: boolean;
    readonly repositoryConfigured: boolean;
    readonly repositoryMetadataUrl?: string;
    readonly lastCheckedAt?: string;
    readonly lastStatus: "idle" | "up-to-date" | "updated" | "offline" | "failed" | "disabled";
    readonly lastError?: string;
    readonly rootVersion?: number;
    readonly runtimeRevision?: string;
    readonly changed?: boolean;
    readonly message?: string;
  }>;
  /** Session owner 持久化选模读写口（跟随默认 / 结构化会话覆盖）。 */
  sessionModelSelection?: {
    get(conversationId: string): Promise<import("@zhixing-ai/core/contracts").SessionModelSelection>;
    set(
      conversationId: string,
      modelSelection: import("@zhixing-ai/core/contracts").SessionModelSelection,
    ): Promise<import("@zhixing-ai/core/contracts").SessionModelSelection>;
  };
  /** 耐久停机收束点。所有外部停机入口必须先取得 ready-to-stop。 */
  lifecycleShutdown?: LifecycleShutdownAdapter;
  /** executor-only 宿主的有限第一方会话路由；锚点宿主不注入。 */
  conversationRpc?: FirstPartyConversationRpcRouter;
  /** 本机外部程序/智能体窄对话应用端口（仅回环入口可调）。 */
  programConversation?: ProgramConversationApplication;
  /** 宿主前台活动：请求在途与向接入面推送都计入，后台维护据此让路。未注入时不观察。 */
  foregroundActivity?: ForegroundActivityPort;
  /** 实际监听的地址（startServer 监听就绪后回填） */
  listenAddr?: { port: number; host: string };
  /**
   * 会话域组播(observer 名册定向推送)。startServer 在 connections 就绪后
   * 回填;未回填(最小测试 ctx)时 session 推送退化为发起连接单播。
   */
  sessionBroadcast?: SessionBroadcast;
  /**
   * 工作台类接入面的非当前会话活动提示。它不携内容,也不发给当前 observer。
   */
  sessionActivityBroadcast?: SessionActivityBroadcast;
  /**
   * 优雅停机触发器（runServer 在 startServer resolve 后同一微任务绑定）。
   * 仅在 lifecycleShutdown 已耐久到 ready-to-stop 后触发进程清理。
   * 未绑定（start 失败）时 handler 应抛 RpcErrors.internal。
   */
  requestShutdown?: (reason: string) => void;
}

export interface CreateContextOptions {
  config: ServerConfig;
  version: string;
  token: string;
  conversation?: ServerConversationBinding;
  productApi?: ProductApiDispatcher;
  hostInfo?: { workspace?: string; logPath?: string };
  managedHostPublicStatus?: ServerContext["managedHostPublicStatus"];
  recoveryBackupStatus?: ServerContext["recoveryBackupStatus"];
  mcpStatuses?: ServerContext["mcpStatuses"];
  mcpStatusesV2?: ServerContext["mcpStatusesV2"];
  llmComplete?: (prompt: string, role?: "main" | "light", options?: { abortSignal: AbortSignal }) => Promise<string>;
  channelStatuses?: () => readonly Readonly<ChannelStatus>[];
  channelHttpRoutes?: ReadonlyMap<string, HttpHandler>;
  confirmation?: ServerConfirmationBinding;
  readonly serverInfoRuntime?: ServerInfoRuntimeBinding;
  readonly conversationFinalHistory?: ServerContext["conversationFinalHistory"];
  applyModelConfiguration?: ServerContext["applyModelConfiguration"];
  modelCatalog?: ServerContext["modelCatalog"];
  sessionModelSelection?: ServerContext["sessionModelSelection"];
  lifecycleShutdown?: LifecycleShutdownAdapter;
  conversationRpc?: FirstPartyConversationRpcRouter;
  programConversation?: ProgramConversationApplication;
  foregroundActivity?: ForegroundActivityPort;
}

export function createServerContext(opts: CreateContextOptions): ServerContext {
  return {
    config: opts.config,
    version: opts.version,
    token: opts.token,
    startedAt: Date.now(),
    conversation: opts.conversation,
    productApi: opts.productApi,
    hostInfo: opts.hostInfo,
    managedHostPublicStatus: opts.managedHostPublicStatus,
    recoveryBackupStatus: opts.recoveryBackupStatus,
    mcpStatuses: opts.mcpStatuses,
    mcpStatusesV2: opts.mcpStatusesV2,
    llmComplete: opts.llmComplete,
    channelStatuses: opts.channelStatuses,
    channelHttpRoutes: opts.channelHttpRoutes,
    confirmation: opts.confirmation,
    serverInfoRuntime: opts.serverInfoRuntime,
    conversationFinalHistory: opts.conversationFinalHistory,
    applyModelConfiguration: opts.applyModelConfiguration,
    modelCatalog: opts.modelCatalog,
    sessionModelSelection: opts.sessionModelSelection,
    lifecycleShutdown: opts.lifecycleShutdown,
    conversationRpc: opts.conversationRpc,
    programConversation: opts.programConversation,
    foregroundActivity: opts.foregroundActivity,
  };
}
