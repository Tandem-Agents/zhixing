import type { JsonSchema } from "./tools.js";

export interface TextAction<I = Record<string, unknown>, O = unknown> {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  /** Only a query that cannot change external state may be marked read-only. */
  readOnly?: boolean;
  /** Called after schema validation, while the engine has released its tool slot. */
  confirm?(input: I, signal: AbortSignal): Promise<boolean>;
  run(input: I, signal?: AbortSignal): Promise<O>;
}

export interface TextActionProgress {
  round: number;
  phase: "deciding" | "calling";
  tool?: string;
  input?: unknown;
}

export interface TextActionRequest<R> {
  goal: string;
  tools: TextAction[];
  maxRounds: number;
  parseFinal(payload: unknown): { ok: true; result: R } | { ok: false; reason: string };
}

export interface TextCompletion {
  complete(prompt: string, signal?: AbortSignal): Promise<string>;
  consumeComplete?<T>(prompt: string, consume: (text: string) => T, signal?: AbortSignal): Promise<T>;
  onProgress?(progress: TextActionProgress): void;
}

export type TextActionOutcome<R> =
  | { kind: "done"; result: R; rounds: number }
  | { kind: "exhausted"; rounds: number }
  | { kind: "error"; reason: string; uncertain?: true };

export type RunTextActions = <R>(
  request: TextActionRequest<R>,
  port: TextCompletion,
  signal?: AbortSignal,
) => Promise<TextActionOutcome<R>>;
