import { collectModelCompletion } from "@zhixing-ai/core/types";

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
  stream: Parameters<typeof collectModelCompletion>[0],
  maxChars = 100_000,
  signal?: AbortSignal,
): Promise<string> {
  return (await collectModelCompletion(stream, signal, undefined, maxChars)).text;
}
