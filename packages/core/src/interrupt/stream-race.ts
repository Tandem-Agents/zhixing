/**
 * `wrapStreamWithAbortRace` —— stream 中断响应的基础层。
 *
 * 保证:被包装 stream 的 `iterator.next()` 在 `controller.signal.aborted`
 * 后短时间内返回 `{ done: true }`,不依赖底层 stream 自身响应 abort。
 *
 * 与 idle-timer 的关系:race 是基础能力,永远生效,无开关;idle-timer 是
 * 可选叠加层。看门狗 facade 根据 policy 组合两层(`idleTimeoutMs <= 0` 时
 * 仅包 race)。这层解耦的关键收益:idle-timer 关闭时 abort 响应延迟保证
 * 不丢失;mock 测试场景下底层 stream 完全不响应 abortSignal,race 是唯一
 * 能让 watchdog disabled 路径也通过测试的机制;真实 SDK 路径下 race 与 SDK
 * 自身的 abort 响应形成双保险,把"abort 响应延迟上界"从"取决于 SDK"提升到
 * "取决于本模块"。
 *
 * 资源回收:每次 `next()` 前注册 abort listener、settle 后立即
 * `removeEventListener`。任何分支(正常 / abort / throw)都过 cleanup。
 */

/**
 * 包装 stream,让 `iterator.next()` race `controller.signal`:
 * abort 触发后立即返回 `{ done: true }`。
 *
 * 不挂任何 timer、不依赖任何 policy——纯粹的 race 能力。
 */
export function wrapStreamWithAbortRace<T>(
  stream: AsyncIterable<T>,
  controller: AbortController,
): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator](): AsyncGenerator<T, void, undefined> {
      const iterator = stream[Symbol.asyncIterator]();
      let done = false;
      try {
        while (true) {
          const result = await waitForRead(controller.signal, () => iterator.next()).catch(error => {
            if (controller.signal.aborted) return;
            throw error;
          });
          if (!result) return;
          if (result.done) { done = true; return; }
          yield result.value;
        }
      } finally {
        // A stalled next must not hold the cancellation path open.
        if (!done) {
          try { void iterator.return?.().catch(() => undefined); }
          catch { /* The original outcome takes precedence. */ }
        }
      }
    },
  };
}

/** 仅用于可放弃的读取和询问。已经交付的写入必须等实际结果。 */
export async function waitForRead<T>(signal: AbortSignal | undefined, read: () => T | Promise<T>): Promise<T> {
  if (!signal) return read();
  signal.throwIfAborted();
  let abort!: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      Promise.resolve(read()).then(resolve, reject);
    });
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
