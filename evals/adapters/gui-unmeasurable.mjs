export const GUI_ADAPTER_MANIFESTS = Object.freeze({
  cursor: Object.freeze({
    agentId: "cursor",
    baselineVersion: "3.24.12",
    status: "unmeasurable: gui-only-on-current-host",
  }),
  antigravity: Object.freeze({
    agentId: "antigravity",
    baselineVersion: "desktop",
    status: "unmeasurable: gui-only-on-current-host",
  }),
});

/**
 * @param {import("../contracts/types.js").AgentAdapter} adapter
 * @returns {import("../contracts/types.js").AgentAdapter}
 */
function defineGuiAdapter(adapter) {
  return Object.freeze(adapter);
}

/**
 * @param {"cursor" | "antigravity"} agentId
 * @returns {import("../contracts/types.js").AgentAdapter}
 */
function createGuiOnlyAdapter(agentId) {
  const manifest = GUI_ADAPTER_MANIFESTS[agentId];
  return defineGuiAdapter({
    id: agentId,
    interfaceMode: /** @type {const} */ ("gui_only"),
    recoveryMode: /** @type {const} */ ("none"),
    requiresHostPort: false,
    supportsProprietaryTask() {
      return false;
    },
    checkMeasurability({ taskSpec }) {
      if (taskSpec?.is_proprietary) {
        return {
          status: /** @type {const} */ ("out_of_scope"),
          reason: "out_of_product_scope: zhixing_managed_channel_durable_delivery",
        };
      }
      return {
        status: /** @type {const} */ ("unmeasurable"),
        reason: manifest.status,
      };
    },
    resolveIsolationEnforcementMode() {
      return {
        enforcementMode: /** @type {const} */ ("unrestricted_host_shell"),
        candidateNetworkDistPath: null,
      };
    },
    async openSession() {
      throw new Error(`GUI-only candidate '${agentId}' has no non-GUI programmatic entrypoint (${manifest.status})`);
    },
    async inspectDurableState(ctx) {
      return {
        status: /** @type {const} */ ("unknown_or_unreachable"),
        completedTurnCount: 0,
        currentStageCompleted: false,
        hasCompletedResult: false,
        neverAdmittedConfirmed: false,
        assistantText: "",
        nativeSessionId: typeof ctx?.nativeSessionId === "string" ? ctx.nativeSessionId : null,
      };
    },
    async probeDoctor() {
      return {
        agentId,
        measurable: false,
        probedVersion: manifest.baselineVersion,
        interfaceMode: /** @type {const} */ ("gui_only"),
        recoveryMode: /** @type {const} */ ("none"),
        unmeasurableReason: manifest.status,
        guiOnlyStatus: manifest.status,
      };
    },
  });
}

export const cursorAdapter = createGuiOnlyAdapter("cursor");
export const antigravityAdapter = createGuiOnlyAdapter("antigravity");
