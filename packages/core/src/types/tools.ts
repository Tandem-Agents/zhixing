/**
 * 工具系统类型定义
 *
 * 设计原则：
 * - 自描述：每个工具声明自己的能力和安全约束
 * - Fail-closed 默认值：未声明的属性取保守值（有副作用、不可并行、需要权限）
 * - JSON Schema 作为参数描述格式：这是 LLM API 的通用标准
 *
 * 对比 Claude Code：它用 buildTool() 工厂 + 多个布尔属性。
 * 我们的设计类似但更显式 — 安全属性直接在接口上，不需要工厂函数。
 */

import type {
  DeliveryResult,
  DeliveryTarget,
  OutboundContent,
} from "../channels/types.js";
import type { LLMRoles, ResolvedRoleThinking } from "./llm.js";
import type { BoundaryCrossing } from "../security/types.js";

// ─── Turn 上下文 ───

/**
 * TurnOrigin —— turn 发起入口的元信息。
 *
 * 用途：
 *   - 远程确认：`TextConfirmationRenderer` 读 `target` 决定把确认消息发回哪里
 *   - 审计：`triggeredBy` 记录是谁触发了这个 turn
 *   - RPC 推送过滤：`channel="rpc"` + `triggeredBy=connectionId` 支持定向通知
 *
 * 3 个 turn 入口的填充约定：
 *   - 通道用户消息 → `{ channel: msg.channelId, target: replyTarget, triggeredBy: msg.from }`
 *   - RPC `session.send`（Web UI / IDE）→ `{ channel: "rpc", triggeredBy: connectionId }`
 *   - Scheduler → ephemeralRuntime → `{ channel: "scheduler", target?: task.deliveryTarget, triggeredBy: task.id }`
 *
 * REPL / 一次性 CLI 命令下 turnOrigin 为 undefined（本地 TTY 走 TerminalRenderer，不需要回程地址）。
 */
export interface TurnOrigin {
  /** 对话应用绑定的输入来源，不由消息正文或模型指定。 */
  messageIdentity?: import("./messages.js").MessageInputIdentity;
  /** 产品应用提供的交接来源；不由模型或接入参数指定，也不授予权限。 */
  worksceneContinuation?: {
    readonly kind: "task" | "resume" | "result";
    readonly conversationId: string;
    readonly runId: string;
    readonly returnConversationId?: string;
  };
  /** 入口通道标识符。已知值：feishu / dingtalk / wechat / rpc / cli / scheduler；新通道可自由扩展。 */
  channel: string;
  /** 投递目标——若可达则确认请求路由到这里（通道用户回复的原会话）。 */
  target?: DeliveryTarget;
  /** 触发者（用户 ID / connectionId / taskId）——审计 + 推送过滤。 */
  triggeredBy?: string;
  /**
   * 发起接入面的能力声明。工具只能据此判断"本 turn 结束后是否有真实 consumer
   * 承接控制意图"，不得按 channel 名白名单推断。
   */
  surface?: {
    capabilities?: {
      postTurnControl?: boolean;
    };
  };
  /** 产品应用为本次运行启用的排他初始控制工具名；不由模型或接入参数指定，也不授予权限。 */
  enabledControls?: readonly string[];
  /**
   * 推进原任务的执行运行：宿主在确认或降级时冻结进执行意向，运行据此精确定位推进会话、模式与确认的草案；
   * 不由模型、消息正文或接入参数指定。
   */
  advancementExecution?: TurnOriginAdvancementExecution;
}

export interface TurnOriginAdvancementExecution {
  readonly sessionId: string;
  readonly mode: "advancement" | "direct";
  /** 确认执行时为被确认的草案；降级执行不带。 */
  readonly draftId?: string;
}

/**
 * 每轮对话的跨层元信息：由入口（Channel InboundRouter 等）构造，
 * 穿透 SessionRuntime → AgentRuntime → 每次 tool.call 的 ToolExecutionContext。
 *
 * REPL 等无 channel 场景下所有字段可为 undefined，工具需支持降级路径。
 */
/**
 * 生成一个全局 Turn ID。
 *
 * 格式：`turn_${base36Time}_${rand}`——与 Outbox entry id 语义相近，便于日志交叉定位。
 *
 * 统一实现位置：所有 turn 入口（channel InboundRouter / RPC session / scheduler）
 * 共用此函数，保证格式一致 + 未来调整（如碰撞率升级为 UUID）只需改一处。
 */
export function generateTurnId(): string {
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `turn_${ts}_${rand}`;
}

/**
 * 宿主裁决、本次运行必须带上的上下文：文字进当前用户消息的上下文块，图片随本次消息附上；
 * 运行体原样注入发送视图，不落盘。
 */
export interface RequiredUserContext {
  readonly text: string;
  readonly images?: readonly import("./messages.js").ImageSource[];
}

export interface TurnContext {
  /** Frozen by the issuing owner before the assignment is signed. */
  readonly ownerContext?: {
    readonly scheduler?: import("../context/turn-context.js").TurnContextSection;
    readonly tasks?: import("../context/turn-context.js").TurnContextSection;
    readonly inProgress: boolean;
    readonly acceptance?: string;
  };
  /** 产品应用投影的当前可停止委托，仅供本次运行定位，不产生授权。 */
  worksceneTasks?: readonly import("../workscene/continuation.js").WorksceneTaskReference[];
  /** 指派投影里宿主为本次运行裁决的必需上下文（如推进执行运行的原任务与契约），运行体必须注入。 */
  requiredUserContext?: readonly RequiredUserContext[];
  /** 全局唯一 turn 标识（用于观测 / Outbox Turn Slot 关联）。 */
  turnId?: string;
  /** 当前 turn 绑定的用户 target */
  emissionTarget?: DeliveryTarget;
  /** 直接向用户发送 commitment（经 Outbox）
   *
   * `meta.toolName` 由 AgentLoop 层注入（每次 tool.call 注入当前工具名），
   * 用于 EmissionSource 的 `tool-commitment.toolName` 字段——提供生产日志中
   * "这条 commit 是哪个工具发的"的可观测性。
   */
  commitToUser?: (
    content: OutboundContent,
    meta?: { toolName?: string },
  ) => Promise<DeliveryResult>;
  /**
   * Turn 发起入口的元信息（远程确认的回程地址）。
   * 填充入口：InboundRouter / RPC session.send / Scheduler→ephemeralRuntime。
   * REPL / 一次性命令为 undefined。
   */
  turnOrigin?: TurnOrigin;
  /**
   * 当前 turn 的用户原始意图（用户消息文本）—— 供 AI 安全管家做"用户意图 vs 操作"
   * 对齐研判。只取用户可信源，不含 agent 推理 / 对话历史。
   */
  userIntent?: string;
}

export interface ConfirmationDisplayContext {
  /** 工具的用户可读名称（例如 MCP 工具的“工具（服务）”）；内置工具由 core 的统一名称表给出，无需在此声明。 */
  readonly toolDisplayName?: string;
  readonly executionDeviceId?: string;
  readonly workscene?: {
    readonly sceneId: string;
    readonly sceneName: string;
  };
}

// ─── JSON Schema ───

/**
 * JSON Schema 属性描述。
 * 这是发送给 LLM 的格式，LLM 根据此 schema 构造工具调用参数。
 */
export interface JsonSchemaProperty {
  type: string;
  description?: string;
  enum?: unknown[];
  items?: JsonSchemaProperty;
  properties?: Record<string, JsonSchemaProperty>;
  required?: string[];
  default?: unknown;
  [key: string]: unknown;
}

/**
 * 工具输入参数的 JSON Schema（顶层必须是 object）。
 */
export interface JsonSchema {
  type: "object";
  properties?: Record<string, JsonSchemaProperty>;
  minProperties?: number;
  maxProperties?: number;
  required?: string[];
  additionalProperties?: boolean;
  description?: string;
}

// ─── 工具执行 ───

/**
 * 工具执行上下文 — 传递给工具 call 函数的运行时信息。
 * 随着系统演进会逐步扩展（如权限信息、会话 ID 等）。
 *
 * 含可选的 turn 元信息（`turnId` / `emissionTarget` / `commitToUser`）：
 * - 这些字段在**channel 发起的用户会话 turn** 中有值
 * - REPL 单次命令、定时任务 ephemeral turn 中均为 undefined
 * - 工具若依赖这些字段，必须同时支持"无上下文"路径（降级为 LLM 叙述）
 */
export interface ToolArtifactSpillRef {
  readonly spillId: string;
  readonly sha256: string;
  readonly totalBytes: number;
  readonly inlineBytes: number;
}

export type ToolArtifactSpillStatus = "spilled" | "spill_failed" | "spill_incomplete";

export interface ToolArtifactSpillStreamWriter {
  write(chunk: Uint8Array): Promise<void> | void;
  abort?(): Promise<void> | void;
  finish(meta: {
    readonly totalBytes: number;
    readonly sha256: string;
    readonly inlineBytes: number;
  }): Promise<ToolArtifactSpillRef>;
}

export interface ToolArtifactSpillPort {
  writeSpill(input: {
    readonly chunks: readonly Uint8Array[];
    readonly totalBytes: number;
    readonly sha256: string;
  }): Promise<ToolArtifactSpillRef>;
  openSpillStream?(): Promise<ToolArtifactSpillStreamWriter> | ToolArtifactSpillStreamWriter;
  readPage(spillId: string, offset: number, limit: number): Promise<Uint8Array>;
}

export interface ToolExecutionContext {
  readonly processRecords?: import("../logging/contracts.js").LogRecordPort;
  readonly mcpRecords?: import("../logging/contracts.js").LogRecordPort;
  /** 当前工作目录 */
  workingDirectory: string;
  /** 可选受控大输出外置端口（由引擎 ToolPort 注入，便于原件读取类工具按原件字节流式外置）。 */
  readonly spillPort?: ToolArtifactSpillPort;
  /** 可选内联模型展示字节上限（UTF-8 字节），供自带行号/格式化视图的工具对齐原件外置触发条件。 */
  readonly maxInlineOutputBytes?: number;
  /** 可选非流式外置写缓冲字节上限（UTF-8 字节），用于受控约束无 openSpillStream 时的原件捕获内存。 */
  readonly maxSpillCaptureBytes?: number;
  /** 免计顶层执行配额、透传冻结规则的归一化单文件读写鉴权回调。 */
  readonly authorizeFileAccess?: (input: {
    readonly path: string;
    readonly access: "read" | "write";
  }) => Promise<void>;
  /** 中止信号，用于取消长时间运行的工具 */
  abortSignal?: AbortSignal;

  /** 当前工具调用 id，用于把工具内部派生的子活动关联回父工具调用。 */
  toolCallId?: string;
  /** 引擎授权并锁定的目标，用于效果端提交前复验。 */
  readonly targetResources?: readonly string[];
  /** 可选目标资源预期版本（用于文件写入/编辑 CAS 校验，防止审批等待期或外部改写覆盖新版）。 */
  readonly expectedResourceVersion?: string;
  /** 可选跨恢复稳定效果幂等键（用于持久化本地写回执与重启对账防重）。 */
  readonly effectIdempotencyKey?: string;
  /** 可选当前权威写者代际（供支持栅栏的执行底座在提交前复核）。 */
  readonly writerEpoch?: number;
  /** 可选单次派发凭据。 */
  readonly dispatchPermit?: string;
  /** 等待设备或指派资格后，在原派发的有效授权内同步进入业务。 */
  readonly atStart?: <T>(enter: () => Promise<T>) => Promise<T>;
  /** 可选提交前写者栅栏校验回调（过时写者抛出 StaleWriterEpochError 阻断首次写入，并可在同一临界区内执行最终提交）。 */
  readonly verifyDispatchFence?: <T = void>(opts?: {
    readonly consumePermit?: boolean;
    readonly executeUnderFence?: (ctx?: {
      readonly setLockAuxPid?: (auxPid: number | undefined) => Promise<void>;
    }) => Promise<T>;
  }) => Promise<T> | T;
  /** 可选本地写回执持久化目录（启用后支持崩溃重启只读 reconcile 与幂等回执查询）。 */
  readonly durableReceiptDir?: string;
  /** 可选非受管外部写者保护模式（用于判定强条件写 CAS 能力边界）。 */
  readonly unmanagedWriterProtection?: "os_mandatory_or_absent" | "exclusive_managed_scope" | "none";
  /** 可选目标级 CAS 保护判定（返回 false 时强前提写发前硬拒）。 */
  readonly supportsCasForTarget?: (resolvedPath: string) => boolean;
  /** 可选测试平台覆盖（用于在单平台宿主上精确核验 POSIX/Windows 条件写保护契约）。 */
  readonly platformOverrideForTest?: NodeJS.Platform;

  // ─── Turn 元信息（可选） ───

  /**
   * 当前 turn 的全局唯一标识，用于日志、事件关联和跨路径因果追溯。
   */
  turnId?: string;

  /**
   * 当前 turn 绑定的用户目标，供工具把副作用归因到用户可见通道。
   */
  emissionTarget?: DeliveryTarget;

  /**
   * 直接向用户发送一条 commitment 消息（经 Outbox），不依赖 LLM 后续叙述。
   * 这是工具直接向用户提交可见结果的统一出口，调用方负责保证消息顺序。
   *
   * 工具的调用契约：
   * - 应仅在该 tool 确实造成了**用户感兴趣的副作用**后调用（如 task 创建成功）
   * - 调用后应检查返回的 `DeliveryResult.success`——仅当 true 才在 ToolResult 里设
   *   `committedToUser: true`；否则降级为 LLM 叙述路径，否则"LLM 不叙述 + commit 未到达"
   *   会让用户完全感知不到副作用
   * - 若整体为 undefined（非 channel 上下文），工具应退化为"在 ToolResult.content 描述结果让 LLM 叙述"
   *
   * 注意：工具看到的 commitToUser 是由 AgentLoop 包装过的——已经自动带上当前工具名，
   * 工具**无需**手动传 `{ toolName }` 参数。
   */
  commitToUser?: (content: OutboundContent) => Promise<DeliveryResult>;

  /**
   * Turn 发起入口的元信息——远程确认的回程地址。
   * 由 AgentRuntime 从 `KernelRunEnvelope.identity.turnContext.turnOrigin` 展开注入；
   * secure-executor 透传到 ConfirmationRequest.turnOrigin 让 Renderer / Hub / Bridge
   * 知道把确认请求推回哪个通道对话 / RPC 连接。
   *
   * REPL / 一次性命令下为 undefined（本地 TerminalRenderer 不需要远程路由）。
   * 远程接入面会用它把确认请求路由回原会话或 RPC 连接。
   */
  turnOrigin?: TurnOrigin;

  /**
   * 当前 turn 的用户原始意图（用户消息文本）—— 由 secure-executor 从
   * turnContext.userIntent 展开注入；供 AI 安全管家做"用户意图 vs 操作"对齐研判，
   * 并沿 Task 子 agent 链路透传，让子 agent 工具调用时管家仍按顶层意图研判
   * （子 agent 不能借助自身收到的 task 文本伪装意图绕过管家）。
   */
  userIntent?: string;

  /**
   * 当前会话可用的 LLM 角色实例（main + light + power）。
   *
   * 入口（cli/run-agent → core agent-loop → tool-executor）创建 ctx 时一次性注入；
   * 工具消费 `ctx.llm.light` 在 I/O 边界做信息净化，避免噪音灌入主上下文；
   * `ctx.llm.power` 是重活槽（基础设施已就位，消费者按需接入）。
   *
   * Optional 的语义：单测 / 极简自动化路径可能不注入。consumer 必须显式分支处理
   * `ctx.llm === undefined`（推荐 graceful degrade，如 WebFetch 退到 raw markdown；
   * 强依赖 LLM 的工具应在 ToolDefinition.description 标注并返回明确 isError）。
   * 禁止 silent return / 抛 throw 给 secure-executor 通用 catch。
   */
  llm?: LLMRoles;

  /**
   * 各角色装配期已解析的思考控制 —— 与 {@link llm} 平行、同路径注入。
   *
   * 工具在 I/O 边界调 `ctx.llm.<role>.chat` 时，附带
   * `thinking: ctx.roleThinking?.<role>` 即让该次调用遵循用户对该角色的思考
   * 配置（已过校验兜底）。缺省（单测 / 未注入路径）→ 不发思考参数，与
   * `ctx.llm` 缺省同款 graceful degrade 语义。
   */
  roleThinking?: ResolvedRoleThinking;
}

export type ToolPresentationArtifact =
  | FileDiffPresentationArtifact
  | GrepResultsPresentationArtifact
  | SubAgentResultPresentationArtifact
  | NotStartedPresentationArtifact;

/**
 * 同批调用按调度规则没有启动（本批选了独占的控制调用）：给模型的结果原文照常，
 * 用户侧据此显示“未执行”，不当成失败。
 */
export interface NotStartedPresentationArtifact {
  kind: "not-started";
  toolCallId: string;
  reason: "exclusive-control";
  /** 本批被选中执行的控制调用的工具名 */
  selectedTool: string;
}

export interface SubAgentResultPresentationArtifact {
  kind: "sub-agent-result";
  toolCallId: string;
  subAgentId: string;
  description: string;
  status: "succeeded" | "failed" | "aborted";
  durationMs: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
  toolUses: number;
  errorOrAbortReason?: string;
  diagnostics?: readonly string[];
}

export interface GrepResultsPresentationArtifact {
  kind: "grep-results";
  query: GrepResultsQuerySummary;
  files: GrepResultsFile[];
  matchedFileCount: number;
  matchedLineCount: number;
  truncated: boolean;
  diagnostics: GrepResultsDiagnostics;
}

export interface GrepResultsQuerySummary {
  pattern: string;
  searchPath?: string;
  glob?: string;
  outputMode: "content" | "files" | "count";
  regexDialect: "line-regexp";
  caseSensitivity: "sensitive" | "ascii-insensitive";
  contextLines: number;
}

export interface GrepResultsFile {
  displayPath: string;
  matches: GrepResultsMatch[];
}

export interface GrepResultsMatch {
  line: number;
  text: GrepResultsLineText;
  contextBefore: GrepResultsContextLine[];
  contextAfter: GrepResultsContextLine[];
}

export interface GrepResultsContextLine {
  line: number;
  text: GrepResultsLineText;
}

export type GrepResultsLineText =
  | {
      text: string;
      truncated: false;
    }
  | {
      text: string;
      truncated: true;
      omittedScalars: number;
    };

export interface GrepResultsDiagnostics {
  executor: "ripgrep" | "node";
  capabilityMode: "native" | "fallback" | "degraded";
  scannedFileCount?: number;
  elapsedMs?: number;
  notes?: string[];
}

export interface FileDiffPresentationArtifact {
  kind: "file-diff";
  path: string;
  operation: "created" | "modified" | "deleted" | "overwritten";
  changeStats: FileDiffChangeStats;
  hunks: FileDiffHunk[];
  truncated?: boolean;
}

export type FileDiffChangeStats =
  | {
      kind: "exact";
      addedLines: number;
      removedLines: number;
    }
  | {
      kind: "unavailable";
      reason: "input-too-large";
    };

export interface FileDiffHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: FileDiffLine[];
}

export type FileDiffLine =
  | {
      type: "context";
      oldLineNumber: number;
      newLineNumber: number;
      content: string;
    }
  | {
      type: "added";
      newLineNumber: number;
      content: string;
    }
  | {
      type: "removed";
      oldLineNumber: number;
      content: string;
    };

/**
 * 工具执行结果
 */
export interface ToolResult {
  content: string;
  isError?: boolean;
  presentation?: ToolPresentationArtifact;

  /**
   * 提示调用方：本工具已通过 `ToolExecutionContext.commitToUser` 向用户发出可视化反馈，
   * LLM 应避免再次叙述（参见系统提示中的 commitment 抑制段）。
   *
   * 仅在工具实际调用了 commitToUser 且承诺已发送/入队后置为 true。
   */
  committedToUser?: boolean;
  /** 结构化输出截断标记（与 isError / writeReceipt 正交，避免调用方反推文本）。 */
  outputTruncated?: boolean;
  /** 结构化原始输出 SHA-256 摘要（必须与 `totalOutputBytes` 来自完全相同的字节序列）。 */
  outputSha256?: string;
  /** 结构化原始输出总字节数（必须与 `outputSha256` 来自完全相同的字节序列，可选）。 */
  totalOutputBytes?: number;
  /** 与 `(outputSha256, totalOutputBytes)` 严格同源的受控外置分页引用（绝不可指向截断展示视图）。 */
  spillRef?: ToolArtifactSpillRef;
  /** 外置状态标记（`spilled` | `spill_failed` | `spill_incomplete`）。 */
  spillStatus?: ToolArtifactSpillStatus;
  /** 外置失败或原件不可取回说明。 */
  spillError?: string;
  /** 结构化写入回执（与输出截断正交，写入成功不会因截断被误标失败）。 */
  writeReceipt?: {
    readonly committed: boolean;
    readonly target: string;
    readonly effectIdempotencyKey?: string;
    readonly resourceVersionBefore?: string;
    readonly resourceVersionAfter?: string;
  };
  /** 可选执行取证（三轴正交，供引擎调度器准确区分未启动、已证实写者停止与未证实写者隔离）。 */
  executionEvidence?: {
    readonly effectNotStarted?: boolean;
    readonly effectFailedCleanly?: boolean;
    readonly writerStopped?: boolean;
    readonly finalCommitEpochFenced?: boolean;
    readonly noExternalJob?: boolean;
    readonly casMismatch?: boolean;
    /** An explicit refusal before any operation on the requested target. */
    readonly permissionDenied?: boolean;
    readonly processProof?: {
      readonly rootPid?: number;
      readonly rootExited: boolean;
      readonly descendantsExited: boolean;
      readonly pipesClosed: boolean;
      readonly writerStopped: boolean;
      readonly jobObjectBound?: boolean;
      readonly suspendedSpawn?: boolean;
    };
  };
}

// ─── 工具中断策略 ───

/**
 * 工具被 abort 时的预期行为。每个值表达工具如何响应 ctx.abortSignal。
 *
 * 协议字段是工具自描述的一部分 —— tool-executor 不读取此字段(中断响应是工具
 * 自身职责),仅作为契约文档让审计者 / 维护者 / 未来 background 调度器知道每个
 * 工具的中断语义。新增 background 等高阶行为时,tool-executor 才需要消费。
 */
export type ToolInterruptBehavior =
  /**
   * 立即中止 —— tool.call 内部应在 ctx.abortSignal.aborted 时尽快 reject AbortError 或
   * return partial result。纯 JS 工具（read / edit / grep / web_fetch / load_skill 等）适用。
   */
  | "cancel"
  /**
   * 优雅停止 —— 工具持有外部子进程或长跑资源,abort 时实现 SIGTERM → grace 期 → SIGKILL
   * 升级链。推荐 import 模块层提供的 gracefulKill helper, 不允许自写 SIGTERM/SIGKILL
   * 防止跨平台行为分歧。Bash / 长跑外部程序工具适用。
   */
  | "grace"
  /**
   * 不中止 —— 工具应 yield 一个 background 引用,主 loop 不等待。供未来子 agent 抽象
   * 使用,本里程碑无消费方。
   */
  | "background";

// ─── 工具定义 ───

/**
 * 工具定义 — 工具向系统声明自己的全部信息。
 *
 * 安全属性采用 fail-closed 设计（借鉴 Claude Code）：
 * - isReadOnly 默认 false → 假设有副作用
 * - isParallelSafe 默认 false → 假设不能并发
 * - needsPermission 默认 true → 假设需要用户确认
 *
 * 这意味着新工具如果忘了声明这些属性，系统会采取最保守的策略，
 * 而不是意外地允许危险操作。
 *
 * 子 agent 工具集由 `AgentRoleProfile.enabledTools` 显式声明驱动 —— profile
 * 是工具装配的唯一权威源。防递归（子不能再派子）由 sub-agent profile.enabledTools
 * 不含 "Task" 保证。
 */
export interface ToolDefinition {
  /** 工具名称，全局唯一标识符 */
  name: string;
  /** 工具描述，发送给 LLM 指导工具选择 */
  description: string;
  /** 输入参数的 JSON Schema */
  inputSchema: JsonSchema;

  /** 此工具是否只读（不修改文件系统或外部状态）。默认 false */
  isReadOnly?: boolean;
  /** 此工具是否可以与其他工具并行执行。默认 false */
  isParallelSafe?: boolean;
  /** 此工具是否需要用户权限确认。默认 true */
  needsPermission?: boolean;
  /**
   * 是否每次执行都必须让用户显式拍板。
   *
   * 适用于"关系层"或其它不应被权限规则、AI 安全管家、信任沉淀绕过的副作用工具。
   * 声明后,只要安全策略未直接阻止,执行器都会进入确认 broker;用户只能批准本次
   * 或拒绝,不会产生会话/上下文/全局授权规则。
   */
  requiresExplicitConfirmation?: boolean;

  /**
   * 工具定义时已知的权威展示上下文。
   *
   * 确认面只消费这里的同步上下文,不反查业务状态;例如场景内工具可把闭包捕获的
   * sceneId / sceneName 放进这里,让确认内容展示真实当前场景。
   */
  confirmationDisplayContext?: ConfirmationDisplayContext;

  /** 结果的最大字符数，超出时自动截断。不设置则不限制 */
  maxResultChars?: number;

  /**
   * 单个工具批次内允许同名工具调用的最大数量。
   * 未设置表示不限制；超限调用返回输入级 isError，不会进入工具实现。
   */
  maxCallsPerTurn?: number;

  /**
   * 排他初始控制工具。只有本运行还没有启动过任何工具、且产品经 TurnOrigin.enabledControls
   * 为本运行启用了它时，才能作为批次里唯一被启动的调用；同批其他调用不启动。它成功后本运行结束，
   * 失败则本运行以错误终止。validateInput 在任何工具启动前校验入参，返回错误文本时整批都不启动。
   */
  exclusiveInitialControl?: {
    readonly validateInput: (input: Record<string, unknown>) => string | undefined;
  };

  /**
   * 此工具跨越的安全边界（forward-looking 字段）。
   *
   * 用于让 `BoundaryImpactClassifier`（OperationClassifier 兜底分类器）
   * 按工具自描述的边界判断 OperationClass，避免每个新工具都被默认归为 critical。
   *
   * **何时不应声明**：read / write / edit / glob / grep / bash 通过专属 context
   * classifier（FileSystemClassifier / ShellClassifier）接管——它们的影响取决于运行时
   * 上下文（路径在不在 workspace、命令内容），非静态边界；`CompositeClassifier` 优先
   * contextClassifiers，对这几个工具声明 boundaries 是死代码、**不应**声明。
   * 反之，schedule / save_skill 等“固定写本地应用状态”的工具应声明 `app-state` 边界
   * （判 internal），而非硬编码进 classifier。
   *
   * **何时必须声明**：未来无 context classifier 的新工具（如 web_fetch / web_search /
   * MCP HTTP 工具 / 第三方插件）必须声明，否则 `BoundaryImpactClassifier` 会
   * fail-closed 分类为 critical（每次调用触发 confirm，UX 极差）。
   *
   * 该字段让新工具通过自描述接入通用边界分类，而不是把工具名写进分类器。
   */
  boundaries?: BoundaryCrossing[];

  /**
   * 工具自描述的 system-prompt 引导行（forward-looking 字段）。
   *
   * 由 cli/system-prompt 的 `buildToolUsage` 自动追加到 ## Tool Usage 段——
   * 工具自描述,无需在 cli 包 hardcode 每个工具的提示模板。与 `boundaries` /
   * `permissionArgumentKey` 同属"工具自描述"哲学(21A 既定模式)。
   *
   * 典型用途:
   *   - web_fetch: preapproved hosts 列表(避免与 PermissionRule 字面值重复)
   *   - mcp 工具: 按服务器特性提示参数约定
   *   - 工具特定的"何时用 / 不该用"边界声明
   *
   * 写作约定:
   *   - 每条以 `- ` 开头(融入 markdown bullet 列表)
   *   - 英文(与现有 system prompt 一致风格)
   *   - 简洁,聚焦 LLM 决策时需要知道的信息(don't restate description)
   */
  systemPromptHints?: readonly string[];

  /**
   * Pre-rendered tool guidance, owned by the tool's product/implementation.
   * Rendered verbatim after delegation and before reference material, in tool
   * order. Captured with the tool set for the runtime lifetime; absent tools
   * contribute no section. Unlike hints, this is a complete Markdown section.
   */
  systemPromptGuidance?: string;

  /**
   * 本工具是否可能在成功执行后自行向用户发送可见确认消息，并在 ToolResult 中
   * 设置 `committedToUser: true`。
   *
   * 仅用于 system prompt 聚合方决定是否需要渲染 COMMITMENT_SIGNAL 解释。
   * 默认 false。不要因为工具"有副作用"就设置；只有实际使用
   * `ToolExecutionContext.commitToUser` 的工具才应声明。
   */
  mayCommitToUser?: boolean;

  /**
   * 权限规则匹配时使用哪个输入字段作为 "argument"（forward-looking 字段）。
   *
   * `PermissionStore` 在匹配 `pattern.argument` glob 时需要从工具参数中提取一个字符串。
   * 默认使用内置启发式（priority list `path / file_path / target / destination`，否则取
   * 第一个 string 字段）——对单 string 字段工具够用，但对多 string 字段工具
   * （如未来 `web_fetch { url, prompt? }`、`web_search { query, allowed_domains? }`）
   * 不可靠，可能命中错误字段。
   *
   * 推荐每个 `needsPermission: true` 的工具显式声明，避免依赖隐式约定。
   * 仅 `needsPermission: false` 的工具（glob / grep）不进权限匹配链路，无需声明。
   *
   * 实际生效路径：CLI / serve 入口注入 `createToolAwareExtractor(tools)` 到
   * `PermissionStoreOptions.extractArgument`；store 在 match 时优先用此字段、
   * 未声明则降级到内置启发式。
   *
   * 该字段让权限匹配读取工具声明的主参数，而不是猜测第一个字符串字段。
   */
  permissionArgumentKey?: string;

  /**
   * 显式声明此工具的参数中哪些字段代表文件路径（由 ToolFilePathExtractor 与
   * PathResolveMiddleware 解析为 normalized `resolvedAccess.paths`）。
   * 绝不把 url / command / sceneId / action 等非文件路径键写入此处。
   */
  readonly filePathArgumentKeys?: readonly string[];

  /**
   * 确认卡展示前的可选预检钩子：若返回 `earlyReturn` 则直接结束而不弹出确认卡；
   * 若返回 `displayInput` 则作为确认卡展示负载（用于如 `skill_save` 完整预览基准与最终附件）。
   */
  readonly prepareConfirmation?: (
    input: Record<string, unknown>,
    context: ToolExecutionContext,
  ) => Promise<{
    readonly earlyReturn?: ToolResult;
    readonly displayInput?: Record<string, unknown>;
  }>;

  /**
   * 工具被 abort 时的预期行为。默认 "cancel" —— 纯 JS 工具(read/edit/grep 等)
   * 立即中止;持有外部子进程的工具(bash)应声明 "grace" 并 import gracefulKill helper
   * 实现 SIGTERM → grace 期 → SIGKILL 升级链。
   *
   * 协议字段是工具自描述的一部分 —— tool-executor 不读取此字段, 工具自身负责按
   * 声明实现中断响应。详见 ToolInterruptBehavior 各 variant 的注释。
   */
  interruptBehavior?: ToolInterruptBehavior;

  /**
   * 显式副作用分级（缺省按 fail-closed 视作 `"external"`）：
   * - `"pure_read"`: 无外部可见副作用的纯读工具，可流中无冲突早发；
   * - `"stateful_local"`: 修改本地文件或应用状态；
   * - `"external"`: 外部命令、网络写入或效果边界不明。
   */
  readonly effectClass?: "pure_read" | "stateful_local" | "external";
  /** Exact, trusted branches of one tool. All other inputs retain its declared ceiling. */
  readonly operations?: {
    readonly argument: string;
    readonly pureReads?: readonly string[];
    /** The effect owner serializes these commands. They hold no local data resource while waiting. */
    readonly ownerSerialized?: readonly string[];
  };

  /**
   * 静态冲突域标识（缺省 `"*"`）；无本地工作区写权的外围工具声明独立域以免阻塞本地工作区。
   */
  readonly conflictDomain?: string;

  /** 由可信实现申明在文件落地时消费派发许可和写入回执，不能根据工具名称推定。 */
  readonly fileCommit?: "write" | "edit" | "materialize" | "create";

  /**
   * 可信资源身份解析器：将当次入参解析为规范底层资源键集合（如 `fs:id:<dev>:<ino>`）。
   */
  readonly resolveResourceKeys?: (
    input: Record<string, unknown>,
    workingDirectory: string,
  ) => Promise<readonly string[]> | readonly string[];

  /** 按原调用与目标只读核实已提交回执。缺失或无法验证时不得发起新写入。 */
  readonly readReceipt?: (
    input: Readonly<Record<string, unknown>>,
    context: Pick<ToolExecutionContext, "toolCallId" | "turnId">,
  ) => Promise<string | undefined>;

  /**
   * 执行工具
   * @param input - 经过 schema 验证的输入参数
   * @param context - 运行时上下文（工作目录、中止信号等）
   */
  call(
    input: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolResult>;
}

export interface ToolSideEffectObserver {
  start(tool: ToolDefinition, input: Record<string, unknown>): Promise<unknown>;
  finish(
    token: unknown,
    result: { readonly status: "ok" | "failed" | "aborted" },
  ): Promise<void>;
}

/**
 * 发送给 LLM 的工具声明（不包含实现细节）。
 * Provider 层使用此类型构造 API 请求。
 */
export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** 协议原生延迟加载标记（如 Anthropic `defer_loading: true`）。 */
  deferLoading?: boolean;
}

/** 从 ToolDefinition 提取 ToolSpec（去掉实现细节，只留 LLM 需要的信息） */
export function toToolSpec(tool: ToolDefinition): ToolSpec {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  };
}
