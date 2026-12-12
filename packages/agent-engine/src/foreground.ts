import { effectKey, subrunCallKey } from "./call-identity.js";
import type { UnconfirmedEffectRecord } from "./contracts.js";

export interface ForegroundOwner {
  readonly runId: string;
  readonly knownForegroundChildIds: Set<string>;
  readonly unconfirmedEffects: UnconfirmedEffectRecord[];
}

/** Only this parent's own timeout is provisional. A child's sealed effects are history. */
export function releaseForeground(parent: ForegroundOwner, id: string): void {
  if (!parent.knownForegroundChildIds.delete(id) || !parent.unconfirmedEffects.length) return;
  const callKey = subrunCallKey(id);
  const key = effectKey(parent.runId, { callKey });
  const index = parent.unconfirmedEffects.findIndex(effect => effect.callKey === callKey && effect.effectIdempotencyKey === key);
  if (index >= 0) parent.unconfirmedEffects.splice(index, 1);
}
