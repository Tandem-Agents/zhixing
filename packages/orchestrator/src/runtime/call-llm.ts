import {
  assertModelRequest,
  collectModelCompletion,
  type TextCallLLMFn,
  type TextCallLLMWithUsageFn,
  type LLMRole,
  type LLMRoles,
  type ThinkingConfig,
} from "@zhixing-ai/core/types";

function callLLMTextWithUsage(
  role: LLMRole,
  thinking?: ThinkingConfig,
): TextCallLLMWithUsageFn {
  return async (messages, opts) => {
    const request = { messages, tools: [], thinking, includeStreamMetadata: true, abortSignal: opts?.abortSignal };
    assertModelRequest({ ...request, model: role.model }, role.provider);
    return collectModelCompletion(abortSignal => role.chat({ ...request, abortSignal }), opts?.abortSignal);
  };
}

function callLLMText(
  role: LLMRole,
  thinking?: ThinkingConfig,
): TextCallLLMFn {
  const callWithUsage = callLLMTextWithUsage(role, thinking);
  return async (messages, opts) => (await callWithUsage(messages, opts)).text;
}

/**
 * 创建 main 档单发调用 —— 走 `roles.main`。
 *
 * `callText(prompt, "main")` 经此通道执行质量敏感的单发任务。`mainThinking`
 * 由装配期按 main 角色的 thinking 配置解析后传入。
 */
export function createMainCallLLM(
  roles: LLMRoles,
  mainThinking?: ThinkingConfig,
): TextCallLLMFn {
  return callLLMText(roles.main, mainThinking);
}

export function createMainCallLLMWithUsage(
  roles: LLMRoles,
  mainThinking?: ThinkingConfig,
): TextCallLLMWithUsageFn {
  return callLLMTextWithUsage(roles.main, mainThinking);
}

/**
 * 创建 light 档单发调用 —— 走 `roles.light`。
 *
 * `callText` 默认档经此通道执行。`lightThinking`
 * 由装配期按 light 角色的 thinking 配置解析后传入；用户未显式配 `llm.light`
 * 时，light 自动用 main 实例兜底（resolveAuxRole 机制），无需本助手做
 * fallback 决策。
 */
export function createLightCallLLM(
  roles: LLMRoles,
  lightThinking?: ThinkingConfig,
): TextCallLLMFn {
  return callLLMText(roles.light, lightThinking);
}

export function createLightCallLLMWithUsage(
  roles: LLMRoles,
  lightThinking?: ThinkingConfig,
): TextCallLLMWithUsageFn {
  return callLLMTextWithUsage(roles.light, lightThinking);
}
