/**
 * WebFetch distill 模式的 prompt 模板与流式收集器。
 *
 * 切分目的:
 * - prompt 模板独立可调(未来可加多语言/风格变体),与工具主体解耦
 * - collectStream 是通用的 text_delta 累积器,可被其他 light LLM consumer 复用
 *   (如未来 WebSearch 的搜索结果摘要)
 */

import type { StreamEvent } from "@zhixing-ai/core";

export const DISTILL_SYSTEM_PROMPT = `You extract specific information from web content based on a user's prompt.

Guidelines:
- Be concise and focused on the prompt's intent
- Quote relevant passages from the source when helpful
- If the prompt cannot be answered from the content, say so explicitly
- Output as Markdown
- Do not invent information not present in the content`;

/**
 * 拼接发送给 light LLM 的 user message。
 * 结构: prompt + 分隔 + 源信息 + 内容。把用户意图放最前以提示模型聚焦。
 */
export function buildDistillPrompt(url: string, content: string, prompt: string): string {
  return `${prompt}\n\n---\nSource URL: ${url}\n\nContent:\n${content}`;
}

/** Stop reading as soon as the summary exceeds the view, including for a slow model. */
export async function collectStream(
  stream: AsyncGenerator<StreamEvent, void, undefined>,
  maxChars = 100_000,
  signal?: AbortSignal,
): Promise<string> {
  let summary = "";
  for await (const event of stream) {
    signal?.throwIfAborted();
    if (event.type !== "text_delta") continue;
    const remaining = maxChars - summary.length;
    summary += event.text.slice(0, remaining);
    if (event.text.length > remaining) {
      const marker = "[... truncated]";
      return summary.slice(0, Math.max(0, maxChars - marker.length)) + marker.slice(0, maxChars);
    }
  }
  signal?.throwIfAborted();
  return summary;
}
