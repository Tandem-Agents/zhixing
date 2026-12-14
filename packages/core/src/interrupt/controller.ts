import { setMaxListeners } from "node:events";
import type { AbortReason } from "./types.js";

const DEFAULT_MAX_LISTENERS = 50;

/** Keep the native signal. The owning scope releases upstream listeners on normal exit too. */
export function createInterruptController(opts?: {
  readonly parent?: AbortSignal;
  readonly externalSignals?: readonly AbortSignal[];
  readonly maxListeners?: number;
}): AbortController & Disposable {
  const controller = new AbortController();
  setMaxListeners(opts?.maxListeners ?? DEFAULT_MAX_LISTENERS, controller.signal);
  const links: Array<() => void> = [];
  function dispose() {
    controller.signal.removeEventListener("abort", dispose);
    for (const remove of links) remove();
    links.length = 0;
  }
  function follow(source: AbortSignal, parent: boolean) {
    if (controller.signal.aborted) return;
    const forward = () => abortWithReason(controller, parent
      ? { kind: "parent-abort", parentReason: getAbortReason(source) }
      : getAbortReason(source) ?? { kind: "external" });
    if (source.aborted) return forward();
    if (!links.length) controller.signal.addEventListener("abort", dispose, {once:true});
    source.addEventListener("abort", forward, {once:true});
    links.push(() => source.removeEventListener("abort", forward));
  }
  if (opts?.parent) follow(opts.parent, true);
  for (const source of opts?.externalSignals ?? []) follow(source, false);
  return Object.assign(controller, { [Symbol.dispose]: dispose });
}

export function abortWithReason(controller: AbortController, reason: AbortReason): void {
  if (controller.signal.aborted) return;
  controller.abort(reason);
}

/**
 * 安全地从 `AbortSignal` 提取 `AbortReason`。
 *
 * 仅识别本模块通过 `abortWithReason` 触发的 abort;其他来源(外部 signal /
 * 裸 controller.abort() 不带 reason / abort() 传非对象 reason)返回 `null`,
 * 调用方应做"未知中断源"分支处理。
 */
export function getAbortReason(signal: AbortSignal): AbortReason | null {
  if (!signal.aborted) return null;
  const r: unknown = signal.reason;
  if (
    r !== null &&
    typeof r === "object" &&
    "kind" in r &&
    typeof (r as { kind: unknown }).kind === "string"
  ) {
    return r as AbortReason;
  }
  return null;
}

export function forkController(parent: AbortSignal): AbortController & Disposable {
  return createInterruptController({parent});
}
