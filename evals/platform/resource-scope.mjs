/**
 * Deterministic LIFO trial resource scope (`36b` Major #5).
 *
 * Every acquired trial resource (relay, execution environment, child host, broker token, arena)
 * registers its release action immediately upon creation. `releaseAll()` executes in reverse LIFO
 * order; an error in one cleanup never skips remaining cleanups and never masks a primary error.
 */
export class TrialResourceScope {
  constructor() {
    /** @type {Array<{ label: string, fn: () => Promise<void> | void }>} */
    this.#cleanups = [];
    this.#released = false;
  }

  /** @type {Array<{ label: string, fn: () => Promise<void> | void }>} */
  #cleanups;
  #released;

  /**
   * Register a cleanup action executed in reverse registration order.
   * @param {string} label
   * @param {() => Promise<void> | void} fn
   */
  defer(label, fn) {
    if (this.#released) {
      throw new Error(`Cannot register resource '${label}' on an already-released TrialResourceScope`);
    }
    this.#cleanups.push({ label, fn });
  }

  /**
   * Release all registered resources in reverse LIFO order.
   * @param {{ suppressErrors?: boolean }} [options]
   * @returns {Promise<{ errors: Array<{ label: string, error: unknown }> }>}
   */
  async releaseAll(options = {}) {
    if (this.#released) return { errors: [] };
    this.#released = true;
    /** @type {Array<{ label: string, error: unknown }>} */
    const errors = [];
    for (let i = this.#cleanups.length - 1; i >= 0; i--) {
      const item = this.#cleanups[i];
      try {
        await item.fn();
      } catch (error) {
        errors.push({ label: item.label, error });
      }
    }
    if (errors.length > 0 && !options.suppressErrors) {
      throw new AggregateError(
        errors.map((e) => e.error),
        `TrialResourceScope cleanup encountered ${errors.length} error(s): ${errors.map((e) => e.label).join(", ")}`,
      );
    }
    return { errors };
  }
}

/**
 * Execute an async function within a managed `TrialResourceScope`, guaranteeing
 * reverse-order cleanup without masking a thrown primary error.
 * @template T
 * @param {(scope: TrialResourceScope) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTrialResourceScope(fn) {
  const scope = new TrialResourceScope();
  let primaryFailed = false;
  try {
    return await fn(scope);
  } catch (err) {
    primaryFailed = true;
    throw err;
  } finally {
    await scope.releaseAll({ suppressErrors: primaryFailed });
  }
}
