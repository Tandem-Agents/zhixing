import { claudeCodeAdapter, CLAUDE_CODE_ADAPTER_MANIFEST } from "./claude-code/index.mjs";
import { codexAdapter, CODEX_ADAPTER_MANIFEST } from "./codex/index.mjs";
import { antigravityAdapter, cursorAdapter, GUI_ADAPTER_MANIFESTS } from "./gui-unmeasurable.mjs";
import { opencodeAdapter, OPENCODE_ADAPTER_MANIFEST } from "./opencode/index.mjs";
import { zhixingAdapter, ZHIXING_ADAPTER_MANIFEST } from "./zhixing/index.mjs";

export const HETEROGENEOUS_ADAPTER_MANIFESTS = Object.freeze({
  "claude-code": CLAUDE_CODE_ADAPTER_MANIFEST,
  codex: CODEX_ADAPTER_MANIFEST,
  opencode: OPENCODE_ADAPTER_MANIFEST,
  cursor: GUI_ADAPTER_MANIFESTS.cursor,
  antigravity: GUI_ADAPTER_MANIFESTS.antigravity,
});

export const ALL_ADAPTER_MANIFESTS = Object.freeze({
  zhixing: ZHIXING_ADAPTER_MANIFEST,
  ...HETEROGENEOUS_ADAPTER_MANIFESTS,
});

/**
 * Extensible polymorphic `AgentAdapter` registry (`36b` §四 Criterion #1:
 * adding a 5th agent requires ONLY implementing `AgentAdapter` and registering it here—zero edits to `evals/execution/`!).
 */
export class AdapterRegistry {
  /** @type {Map<string, import("../contracts/types.js").AgentAdapter>} */
  #adapters = new Map();

  /**
   * @param {Iterable<import("../contracts/types.js").AgentAdapter>} [initialAdapters]
   */
  constructor(initialAdapters = []) {
    for (const adapter of initialAdapters) {
      this.register(adapter);
    }
  }

  /**
   * @param {import("../contracts/types.js").AgentAdapter} adapter
   */
  register(adapter) {
    if (!adapter || typeof adapter.id !== "string" || !adapter.id.trim()) {
      throw new Error("AdapterRegistry.register requires an adapter with a non-empty string `id`");
    }
    this.#adapters.set(adapter.id, adapter);
    return this;
  }

  /**
   * @param {string} agentId
   */
  get(agentId) {
    const found = this.#adapters.get(agentId);
    if (!found) {
      throw new Error(`Unsupported candidate agentId: ${agentId}`);
    }
    return found;
  }

  /**
   * @param {string} agentId
   */
  has(agentId) {
    return this.#adapters.has(agentId);
  }

  list() {
    return [...this.#adapters.values()];
  }
}

export function createDefaultAdapterRegistry() {
  return new AdapterRegistry([
    zhixingAdapter,
    claudeCodeAdapter,
    codexAdapter,
    opencodeAdapter,
    cursorAdapter,
    antigravityAdapter,
  ]);
}

export const DEFAULT_ADAPTER_REGISTRY = createDefaultAdapterRegistry();
