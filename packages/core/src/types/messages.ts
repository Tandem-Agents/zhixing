/**
 * 对话消息类型系统
 *
 * 设计原则：
 * - Provider 无关：内部表示不绑定任何 LLM 厂商格式，Provider 层负责互转
 * - 判别联合：ContentBlock 通过 type 字段区分，支持穷尽模式匹配
 * - 遵循 Anthropic Messages API 的消息模型（role + content blocks），
 *   因为它比 OpenAI 的扁平模型更具表达力，且 OpenAI 格式可无损转换到此格式
 */

// ─── 角色 ───

/**
 * 对话角色。
 * 不包含 'system' — 系统提示通过 ChatRequest.systemPrompt 独立传递，
 * 这是有意为之：系统提示的组装和消息历史是不同的关注点。
 */
export type Role = "user" | "assistant";

// ─── 内容块 ───

/**
 * 文本块来自本地文件材料时的有界结构化描述：只供历史与观察表面渲染紧凑材料标记，
 * 不进入模型提示或 Provider 出站请求；旧记录缺省时按原文本诚实展示，不从 text 原文反推。
 */
export interface TextFileMaterial {
  readonly kind: "file";
  readonly name: string;
  readonly byteSize: number;
}

const MAX_TEXT_FILE_MATERIAL_NAME_UNITS = 256;
const INVALID_MATERIAL_NAME_RE =
  /[\p{Cc}\u2028\u2029\[\]]|(?<![\ud800-\udbff])[\udc00-\udfff]|[\ud800-\udbff](?![\udc00-\udfff])/u;
const LONE_SURROGATE_RE =
  /(?<![\ud800-\udbff])[\udc00-\udfff]|[\ud800-\udbff](?![\udc00-\udfff])/gu;
const MATERIAL_NAME_STRIP_RE = /[\p{Cc}\u2028\u2029\[\]]+/gu;

/** 持久文本材料元数据的严格形状校验：只接受封闭字段与单行有界名称。 */
export function isTextFileMaterial(value: unknown): value is TextFileMaterial {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const record = value as Record<string, unknown>;
  return (
    Object.keys(record).sort().join(",") === "byteSize,kind,name" &&
    record.kind === "file" &&
    typeof record.name === "string" &&
    record.name.length > 0 &&
    record.name.length <= MAX_TEXT_FILE_MATERIAL_NAME_UNITS &&
    !INVALID_MATERIAL_NAME_RE.test(record.name) &&
    typeof record.byteSize === "number" &&
    Number.isSafeInteger(record.byteSize) &&
    record.byteSize >= 0
  );
}

/** 同源构造有界文件材料描述：清洗控制字符、方括号与孤立代理项，截断时不切半个代理对。 */
export function createTextFileMaterial(
  rawName: string,
  byteSize: number,
): TextFileMaterial {
  if (!Number.isSafeInteger(byteSize) || byteSize < 0) {
    throw new TypeError("Text file material byteSize must be a non-negative safe integer");
  }
  const cleaned =
    rawName
      .replace(LONE_SURROGATE_RE, "\ufffd")
      .replace(MATERIAL_NAME_STRIP_RE, " ")
      .trim() || "unnamed";
  let name = cleaned;
  if (name.length > MAX_TEXT_FILE_MATERIAL_NAME_UNITS) {
    let end = MAX_TEXT_FILE_MATERIAL_NAME_UNITS;
    const last = name.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
    name = name.slice(0, end).trimEnd() || "unnamed";
  }
  return { kind: "file", name, byteSize };
}

export interface TextBlock {
  type: "text";
  text: string;
  material?: TextFileMaterial;
  /**
   * 协议受控文本元状态（例如 OpenAI Responses assistant message 的 `phase` 与 `itemId`）。
   * 仅由对应受控适配器写入，跨来源或跨协议回放时隔离，绝不猜造。
   */
  protocolState?: TextProtocolState;
}

const VALID_PROTOCOLS = new Set([
  "openai-compatible",
  "openai-responses",
  "anthropic-messages",
  "google-interactions",
]);
const CONTROL_CHAR_RE = /[\p{Cc}\u2028\u2029]/u;
const MAX_PROVENANCE_ID_CHARS = 256;
const MAX_SOURCE_ORIGIN_KEY_CHARS = 512;
const MAX_PROTOCOL_SIGNATURE_CHARS = 65_536;
export const MAX_PROTOCOL_STATE_OPAQUE_BYTES = 262_144;
const MAX_PROTOCOL_OPAQUE_CHARS = MAX_PROTOCOL_STATE_OPAQUE_BYTES;

function isPlainBoundedObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isBoundedIdentifierString(value: unknown, maxLen: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLen &&
    !CONTROL_CHAR_RE.test(value)
  );
}

/**
 * 文本块的受控协议状态（目前用于 OpenAI Responses assistant message 的 `phase` / `itemId`）。
 */
export interface TextProtocolState {
  readonly protocol: "openai-responses";
  readonly sourceConnectionId: string;
  readonly sourceOriginKey: string;
  readonly sourceAuthDomain?: string;
  readonly sourceModel: string;
  readonly phase?: "commentary" | "final_answer";
  readonly itemId?: string;
}

const TEXT_PROTOCOL_STATE_ALLOWED_KEYS = new Set([
  "protocol",
  "sourceConnectionId",
  "sourceOriginKey",
  "sourceAuthDomain",
  "sourceModel",
  "phase",
  "itemId",
]);

/** 文本块协议状态的严格封闭校验。 */
export function isTextProtocolState(value: unknown): value is TextProtocolState {
  if (!isPlainBoundedObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!TEXT_PROTOCOL_STATE_ALLOWED_KEYS.has(key)) return false;
  }
  if (value.protocol !== "openai-responses") return false;
  if (!isBoundedIdentifierString(value.sourceConnectionId, MAX_PROVENANCE_ID_CHARS)) return false;
  if (!isBoundedIdentifierString(value.sourceOriginKey, MAX_SOURCE_ORIGIN_KEY_CHARS)) return false;
  if (value.sourceAuthDomain !== undefined && !isBoundedIdentifierString(value.sourceAuthDomain, MAX_PROVENANCE_ID_CHARS)) return false;
  if (!isBoundedIdentifierString(value.sourceModel, MAX_PROVENANCE_ID_CHARS)) return false;
  if (
    value.phase !== undefined &&
    value.phase !== "commentary" &&
    value.phase !== "final_answer"
  ) {
    return false;
  }
  if (
    value.itemId !== undefined &&
    !isBoundedIdentifierString(value.itemId, MAX_PROVENANCE_ID_CHARS)
  ) {
    return false;
  }
  return value.phase !== undefined || value.itemId !== undefined;
}

/**
 * 思考块的有界协议私有推理状态（设计 §2.3）。
 *
 * 严格记录非秘密来源身份（`sourceConnectionId + sourceOriginKey`）、协议、型号与版本，
 * 以及按协议保存的签名、加密推理项或不透明步骤载荷。来源不明的旧记录（缺失本字段）
 * 一律按“来源不同”处理，绝不猜造签名或冒充同来源。
 */
export interface ThinkingProtocolState {
  readonly protocol:
    | "openai-compatible"
    | "openai-responses"
    | "anthropic-messages"
    | "google-interactions";
  readonly sourceConnectionId: string;
  readonly sourceOriginKey: string;
  readonly sourceAuthDomain?: string;
  readonly sourceModel: string;
  readonly payloadVersion: number;
  readonly signature?: string;
  readonly encryptedContent?: string;
  readonly opaqueStep?: string;
}

const THINKING_PROTOCOL_STATE_ALLOWED_KEYS = new Set([
  "protocol",
  "sourceConnectionId",
  "sourceOriginKey",
  "sourceAuthDomain",
  "sourceModel",
  "payloadVersion",
  "signature",
  "encryptedContent",
  "opaqueStep",
]);

/** 思考块协议私有推理状态的严格封闭大小与形状校验。 */
export function isThinkingProtocolState(value: unknown): value is ThinkingProtocolState {
  if (!isPlainBoundedObject(value)) return false;
  for (const key of Object.keys(value)) {
    if (!THINKING_PROTOCOL_STATE_ALLOWED_KEYS.has(key)) return false;
  }
  if (typeof value.protocol !== "string" || !VALID_PROTOCOLS.has(value.protocol)) return false;
  if (!isBoundedIdentifierString(value.sourceConnectionId, MAX_PROVENANCE_ID_CHARS)) return false;
  if (!isBoundedIdentifierString(value.sourceOriginKey, MAX_SOURCE_ORIGIN_KEY_CHARS)) return false;
  if (value.sourceAuthDomain !== undefined && !isBoundedIdentifierString(value.sourceAuthDomain, MAX_PROVENANCE_ID_CHARS)) return false;
  if (!isBoundedIdentifierString(value.sourceModel, MAX_PROVENANCE_ID_CHARS)) return false;
  if (
    typeof value.payloadVersion !== "number" ||
    !Number.isSafeInteger(value.payloadVersion) ||
    value.payloadVersion < 1 ||
    value.payloadVersion > 100
  ) {
    return false;
  }
  if (
    value.signature !== undefined &&
    (typeof value.signature !== "string" ||
      value.signature.length === 0 ||
      value.signature.length > MAX_PROTOCOL_SIGNATURE_CHARS)
  ) {
    return false;
  }
  if (
    value.encryptedContent !== undefined &&
    (typeof value.encryptedContent !== "string" ||
      value.encryptedContent.length === 0 ||
      value.encryptedContent.length > MAX_PROTOCOL_OPAQUE_CHARS)
  ) {
    return false;
  }
  if (
    value.opaqueStep !== undefined &&
    (typeof value.opaqueStep !== "string" ||
      value.opaqueStep.length === 0 ||
      value.opaqueStep.length > MAX_PROTOCOL_OPAQUE_CHARS)
  ) {
    return false;
  }
  return true;
}

/** 判断消息历史中是否包含需要 v2 协议执行器理解的 `protocolState` 块。 */
export function hasProtocolStateInMessages(messages: readonly Message[]): boolean {
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "thinking" && block.protocolState !== undefined) return true;
      if (block.type === "text" && block.protocolState !== undefined) return true;
    }
  }
  return false;
}

export interface ImageBlock {
  type: "image";
  source: ImageSource;
}

export type ImageSource =
  | { type: "base64"; mediaType: string; data: string }
  | { type: "url"; url: string };

/**
 * 工具调用块 — LLM 请求执行某个工具。
 * 出现在 assistant 消息中。
 */
export interface ToolUseBlock {
  type: "tool_use";
  /** 唯一标识符，用于与后续 ToolResultBlock 配对 */
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/**
 * 工具结果块 — 工具执行的返回值。
 * 出现在 user 消息中，紧跟包含 tool_use 的 assistant 消息之后。
 */
export interface ToolOutputRef {
  readonly callKey: string;
  readonly sha256: string;
  readonly totalBytes: number;
  readonly inlineBytes: number;
}

/** Only tool results in the committed turn can publish output references. */
export interface PublishedToolOutput {
  readonly toolUseId: string;
  readonly spillRef: ToolOutputRef;
}

export function publishedToolOutputs(messages: readonly Message[]): PublishedToolOutput[] {
  return messages.flatMap(message => message.content.flatMap(block =>
    block.type === "tool_result" && block.spillRef
      ? [{ toolUseId: block.toolUseId, spillRef: block.spillRef }] : []));
}

export function isToolOutputRef(value: unknown): value is ToolOutputRef {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ref = value as Record<string, unknown>;
  return Object.keys(ref).sort().join(",") === "callKey,inlineBytes,sha256,totalBytes" &&
    typeof ref.callKey === "string" && ref.callKey.length > 0 && ref.callKey.length <= 2048 &&
    typeof ref.sha256 === "string" && /^[a-f0-9]{64}$/u.test(ref.sha256) &&
    Number.isSafeInteger(ref.totalBytes) && Number.isSafeInteger(ref.inlineBytes) &&
    Number(ref.inlineBytes) >= 0 && Number(ref.totalBytes) >= Number(ref.inlineBytes);
}

export interface ToolResultBlock {
  type: "tool_result";
  /** 对应的 ToolUseBlock.id */
  toolUseId: string;
  /** 续接请求可能只带结果，须保留原调用的名称。 */
  toolName?: string;
  content: string;
  isError?: boolean;
  /**
   * 执行处置事实：只记录调用没有按常规执行的类型化原因，供恢复历史如实显示；不进模型、不进 provider 出站。
   * 缺省即常规执行（含旧记录），不从 content 原文推断。
   */
  disposition?: ToolResultDisposition;
  /** 引用仅用于定位，不授予读取权限，存储标识只从原运行账本取得。 */
  spillRef?: ToolOutputRef;
}

/** 封闭联合：目前只有“同批选了独占控制调用，本调用未启动”。 */
export type ToolResultDisposition = {
  kind: "not-started";
  reason: "exclusive-control";
  /** 本批被选中执行的控制调用的工具名 */
  selectedTool: string;
};

/** 持久处置事实的严格形状校验：只接受封闭联合里的确切字段。 */
export function isToolResultDisposition(value: unknown): value is ToolResultDisposition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).sort().join(",") === "kind,reason,selectedTool" &&
    record.kind === "not-started" && record.reason === "exclusive-control" &&
    typeof record.selectedTool === "string" && record.selectedTool.length > 0 && record.selectedTool.length <= 256;
}

/** 从调用结果的展示件导出要持久的处置事实；展示件本身不持久。 */
export function toolResultDisposition(
  presentation: { readonly kind: string; readonly reason?: unknown; readonly selectedTool?: unknown } | undefined,
): ToolResultDisposition | undefined {
  return presentation?.kind === "not-started" && presentation.reason === "exclusive-control" &&
    typeof presentation.selectedTool === "string"
    ? { kind: "not-started", reason: "exclusive-control", selectedTool: presentation.selectedTool }
    : undefined;
}

/**
 * 思考块 — LLM 的推理过程（如 Claude extended thinking）。
 * 出现在 assistant 消息中。
 *
 * signature：Anthropic extended thinking 的加密签名。Anthropic 协议要求
 * 多轮对话中把思考块**原样**回传（含 signature），服务端解密校验，缺失或被
 * 改写会 400。仅 Anthropic 原生思考块携带；OpenAI 兼容族（DeepSeek 等）的
 * reasoning trace 无此维度，字段留空。出站时有 signature → 原样回传，无 →
 * 降级为文本（跨 provider 续聊兜底，不破坏协议）。
 */
export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
  protocolState?: ThinkingProtocolState;
}

/**
 * 内容块联合类型。
 * 每种块通过 type 字段区分，TypeScript 会自动做类型收窄。
 */
export type ContentBlock =
  | TextBlock
  | ImageBlock
  | ToolUseBlock
  | ToolResultBlock
  | ThinkingBlock;

// ─── 消息 ───

export interface Message {
  role: Role;
  content: ContentBlock[];
  /** 应用层的输入身份；不作为提示正文发送给模型。 */
  inputIdentity?: MessageInputIdentity;
  /**
   * 注意力窗口首部条目（启动装填、摘要或截断说明）的结构标记；不作为提示正文发送给模型。
   * 只由窗口为运行输入读取时写入，普通配对一律不带；运行体只在输入起始两条读取它，
   * 用来区分首部与已接受的配对，正文写什么都不影响判定。
   */
  windowHead?: WindowHeadKind;
}

/**
 * 首部承载的内容类别：context = 启动装填或真实摘要（移除即丢失更早的上下文内容）；
 * note = 截断说明（只说明此前已省略，本身不承载对话内容）。
 */
export type WindowHeadKind = "context" | "note";

export type MessageInputSystemSubsystem =
  | "workscene-continuation"
  | "extension-continuation"
  | "advancement-proxy"
  | "scheduled-job";

export type MessageInputSource =
  | { readonly kind: "user" }
  | { readonly kind: "conversation"; readonly conversationId: string }
  | { readonly kind: "program" }
  | { readonly kind: "channel"; readonly channelId: string }
  | { readonly kind: "system"; readonly subsystem: MessageInputSystemSubsystem };

export interface MessageInputIdentity {
  readonly id: string;
  readonly source: MessageInputSource;
}

export function isV2OnlyMessageInputSource(
  source: MessageInputSource,
): boolean {
  return (
    source.kind === "program" ||
    source.kind === "channel" ||
    source.kind === "system"
  );
}

/**
 * 深拷贝消息列表，仅将携带 `program` / `channel` / `system` 来源的 `inputIdentity`
 * 剥离为 `undefined`，保留 `user` / `conversation` 来源不变，供向旧远端发送兼容
 * `full` 窗口前使用（权威历史保真不被修改）。
 */
export function stripV2OnlyInputIdentitiesForLegacyFullWindow(
  messages: readonly Message[],
): Message[] {
  return messages.map((msg) => {
    const cloned = structuredClone(msg);
    if (cloned.inputIdentity && isV2OnlyMessageInputSource(cloned.inputIdentity.source)) {
      delete cloned.inputIdentity;
    }
    return cloned;
  });
}

function escapeSendViewSpoofableTags(text: string): string {
  return text
    .replace(/<(\/?)system-meta/gi, "<$1system\u2011meta")
    .replace(/<(\/?)input-source/gi, "<$1input\u2011source");
}

function formatInputSourceHeader(source: MessageInputSource): string {
  switch (source.kind) {
    case "user":
      return '<input-source kind="user" />\n';
    case "conversation":
      return `<input-source kind="conversation" id="${source.conversationId}" />\n`;
    case "program":
      return '<input-source kind="program" />\n';
    case "channel":
      return `<input-source kind="channel" id="${source.channelId}" />\n`;
    case "system":
      return `<input-source kind="system" subsystem="${source.subsystem}" />\n`;
  }
}

export interface ProjectMessagesForSendViewOptions {
  readonly isExemptSubAgentTaskFirstMessage?: boolean;
  readonly exemptSubAgentTaskMessageIndex?: number;
}

/**
 * 无副作用发送视图防伪投影：
 * 1. 仅豁免四类受信系统载体块（`messagePrefix` 在 `stateMessages` 之外已豁免、
 *    `windowHead !== undefined`、`tool_result` 消息、子运行 `sub_agent_task` 任务载荷消息）；
 * 2. 对其余全部 `role === "user"` 消息做同形伪造标签碰撞转义（连字符替换为 `\u2011`），
 *    并按耐久 `inputIdentity?.source` 前置只读防伪 `<input-source ... />` 头
 *    （`inputIdentity === undefined` 的历史无证裸消息仅转义不伪造来源头）。
 */
export function projectMessagesForSendView(
  messages: readonly Message[],
  options?: ProjectMessagesForSendViewOptions,
): readonly Message[] {
  return messages.map((msg, index) => {
    if (msg.role !== "user") return msg;
    if (msg.windowHead !== undefined) return msg;
    if (msg.content.some((block) => block.type === "tool_result")) return msg;
    if (
      (index === 0 && options?.isExemptSubAgentTaskFirstMessage === true) ||
      (options?.exemptSubAgentTaskMessageIndex !== undefined &&
        index === options.exemptSubAgentTaskMessageIndex)
    ) {
      return msg;
    }

    const escapedContent: ContentBlock[] = msg.content.map((block) =>
      block.type === "text"
        ? { ...block, text: escapeSendViewSpoofableTags(block.text) }
        : block,
    );

    if (!msg.inputIdentity) {
      return { ...msg, content: escapedContent };
    }

    const header = formatInputSourceHeader(msg.inputIdentity.source);
    const first = escapedContent[0];
    let finalContent: ContentBlock[];
    if (first && first.type === "text" && first.material === undefined) {
      finalContent = [{ ...first, text: `${header}${first.text}` }, ...escapedContent.slice(1)];
    } else {
      finalContent = [{ type: "text", text: header }, ...escapedContent];
    }

    return { ...msg, content: finalContent };
  });
}

// ─── 消息构建辅助函数 ───

/** 创建包含单个文本块的 user 消息 */
export function userMessage(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

/** 创建包含单个文本块的 assistant 消息 */
export function assistantMessage(text: string): Message {
  return { role: "assistant", content: [{ type: "text", text }] };
}

/** 创建包含工具结果的 user 消息 */
export function toolResultMessage(results: ToolResultBlock[]): Message {
  return { role: "user", content: results };
}

/** 从消息的所有 TextBlock 中提取并拼接文本 */
export function extractText(message: Message): string {
  return message.content
    .filter((block): block is TextBlock => block.type === "text")
    .map((block) => block.text)
    .join("");
}

/**
 * 面向模型/Provider 出站转换合并含文件材料的连续文本段：
 * 仅当一段连续的 TextBlock 中至少有一块携带 `material` 时，按原顺序无分隔拼接为一个纯 `TextBlock`（剥离 `material`），
 * 使独立成块的文件材料与相邻散文保持改前完全一致的出站文本与块结构，同时不改变不含 `material` 的普通多 TextBlock 语义。
 */
export function coalesceUserMaterialTextBlocks<T extends ContentBlock>(
  blocks: readonly T[],
): T[] {
  if (!blocks.some((block) => block.type === "text" && block.material !== undefined)) {
    return [...blocks];
  }
  const result: T[] = [];
  for (let i = 0; i < blocks.length; ) {
    const current = blocks[i]!;
    if (current.type !== "text") {
      result.push(current);
      i += 1;
      continue;
    }
    let end = i + 1;
    let hasMaterial = current.material !== undefined;
    while (end < blocks.length && blocks[end]!.type === "text") {
      if ((blocks[end] as TextBlock).material !== undefined) hasMaterial = true;
      end += 1;
    }
    if (!hasMaterial) {
      for (let k = i; k < end; k++) result.push(blocks[k]!);
    } else {
      let merged = "";
      for (let k = i; k < end; k++) merged += (blocks[k] as TextBlock).text;
      result.push({ type: "text", text: merged } as T);
    }
    i = end;
  }
  return result;
}

/** 提取消息中第一个 TextBlock 的文本（找不到返回空串） */
export function extractFirstText(message: Message): string {
  const textBlock = message.content.find(
    (block): block is TextBlock => block.type === "text",
  );
  return textBlock?.text ?? "";
}

/**
 * 替换消息中第一个 TextBlock 的文本，返回新消息（不改原对象）。
 * 消息没有 TextBlock 时，在 content 最前插入一个。
 */
export function replaceFirstText(message: Message, newText: string): Message {
  const hasText = message.content.some((block) => block.type === "text");

  if (!hasText) {
    return {
      ...message,
      content: [{ type: "text" as const, text: newText }, ...message.content],
    };
  }

  let replaced = false;
  const newContent = message.content.map((block) => {
    if (block.type === "text" && !replaced) {
      replaced = true;
      return { ...block, text: newText };
    }
    return block;
  });

  return { ...message, content: newContent };
}

/** 返回最后一条 user 消息的下标；没有则返回 -1 */
export function findLastUserIndex(messages: readonly Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "user") return i;
  }
  return -1;
}

/**
 * 从消息序列尾部倒序找最后一条 assistant 消息；没有则返回 undefined。
 *
 * 典型用途：从一个 run 的协议消息序列（[user, assistant(tool_use),
 * tool_result_user, ..., assistant(总结)]）派生"最终回复"——工具链场景下
 * 中间有多条 assistant，最后一条才是面向用户的总结。
 */
export function findLastAssistantMessage(
  messages: readonly Message[],
): Message | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") return messages[i];
  }
  return undefined;
}

/**
 * 空 assistant 兜底消息 —— run 在首次 LLM 完成前被中断 / 出错、序列里没有
 * 任何 assistant 时，用它补齐"用户-助手"配对。content=[] 是合法 Message：
 * 渲染时跳过、token 估算为 0；让消费方（持久化记录、窗口配对）的代码路径
 * 均一，无需对"无回复的 run"特判。
 *
 * 每次调用返回新对象——消息在系统内按不可变约定流转，共享单例会让任何
 * 一处意外变更扩散到所有持有者，工厂形态从根上消除该风险。
 */
export function emptyAssistantMessage(): Message {
  return { role: "assistant", content: [] };
}

/** 从 assistant 消息中提取所有工具调用 */
export function extractToolCalls(message: Message): ToolUseBlock[] {
  return message.content.filter(
    (block): block is ToolUseBlock => block.type === "tool_use",
  );
}

/** 判断消息是否包含工具调用 */
export function hasToolCalls(message: Message): boolean {
  return message.content.some((block) => block.type === "tool_use");
}
