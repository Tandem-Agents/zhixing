import { createHash } from "node:crypto";
import { effectKey, subrunCallKey } from "./call-identity.js";
import type { UnconfirmedEffectRecord } from "./contracts.js";

export interface ForegroundOwner {
  readonly runId: string;
  readonly knownForegroundChildIds: Set<string>;
  readonly unconfirmedEffects: UnconfirmedEffectRecord[];
}

export function delegateIds(parent: string, callKey: string) {
  const digest = createHash("sha256").update(JSON.stringify([parent, callKey])).digest("hex");
  return { runId: "subrun-" + digest, inputId: "input-" + digest };
}

/** A timeout identifies the entire opening, never a dispatch or a target lock. */
export function foregroundMarker(parent: string, child: string) {
  const callKey = subrunCallKey(child);
  return {
    callKey, effectIdempotencyKey: effectKey(parent, { callKey }),
    toolName: "spawnSubRun", targetResources: ["domain:subrun:" + child],
  };
}

/** Only this parent's own timeout is provisional. A child's sealed effects are history. */
export function releaseForeground(parent: ForegroundOwner, id: string): void {
  if (!parent.knownForegroundChildIds.delete(id) || !parent.unconfirmedEffects.length) return;
  const { callKey, effectIdempotencyKey: key } = foregroundMarker(parent.runId, id);
  const index = parent.unconfirmedEffects.findIndex(effect => effect.callKey === callKey && effect.effectIdempotencyKey === key);
  if (index >= 0) parent.unconfirmedEffects.splice(index, 1);
}
