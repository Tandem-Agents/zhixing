import { ExecutionStartRefusedError, type NormalizedResourceKey } from "./contracts.js";

export type ResourceLockMode = "read" | "write";

export interface ResourceLockLease {
  readonly keys: readonly NormalizedResourceKey[];
  readonly mode: ResourceLockMode;
  release(): void;
}

interface ActiveHold {
  readonly id: number;
  readonly keys: readonly NormalizedResourceKey[];
  readonly mode: ResourceLockMode;
  readonly coHolderGroup?: string;
  refCount: number;
}

const ownedHold = Symbol("resource hold");
type RankedLease = ResourceLockLease & { readonly [ownedHold]?: ActiveHold };
interface Admission {
  readonly coHolderGroup?: string;
  readonly execution?: {
    readonly slots: ExecutionSlotLimiter;
    readonly granted: (release: () => void) => void;
  };
  readonly parentLease?: ResourceLockLease;
}
interface RequestShape extends Admission {
  readonly keys: readonly NormalizedResourceKey[];
  readonly mode: ResourceLockMode;
}
interface PendingRequest extends RequestShape {
  readonly id: number;
  readonly abortSignal?: AbortSignal;
  readonly resolve: (lease: ResourceLockLease) => void;
  readonly reject: (err: Error) => void;
  cleanupAbort?: () => void;
  cleanupSlot?: () => void;
}

/**
 * Check whether two canonical resource keys conflict when at least one lock is exclusive ("write").
 *
 * Key grammar:
 *   - Concrete resource key: e.g. `fs:id:<dev>:<ino>`, `fs:entry:<pDev>:<pIno>:<name>`, or `<domain>:<id>`
 *   - Domain wildcard key: `domain:<domain>:*` (conflicts with every key in that domain)
 *   - Global wildcard key: `domain:*:*` or `*` (conflicts with every key in every domain)
 */
export function resourceKeysOverlap(
  a: NormalizedResourceKey,
  b: NormalizedResourceKey,
  domainOf?: (key: NormalizedResourceKey) => string,
): boolean {
  if (a === b) return true;
  if (a === "*" || a === "domain:*:*" || b === "*" || b === "domain:*:*") return true;

  const domA = extractDomain(a, domainOf);
  const domB = extractDomain(b, domainOf);
  const isWildA = isDomainWildcardKey(a);
  const isWildB = isDomainWildcardKey(b);
  if ((isWildA || isWildB) && domA === domB) {
    return true;
  }
  return false;
}

function isDomainWildcardKey(key: NormalizedResourceKey): boolean {
  if (key.startsWith("domain:") && key.endsWith(":*")) {
    return true;
  }
  // Defensive compatibility for two-segment `<domain>:*` wildcards (e.g. `workspace:*`)
  // emitted by external ToolPorts, without matching concrete `fs:` keys.
  if (!key.startsWith("fs:") && key.endsWith(":*")) {
    const firstColon = key.indexOf(":");
    const lastColon = key.lastIndexOf(":");
    return firstColon > 0 && firstColon === lastColon;
  }
  return false;
}

/**
 * Check whether any pair of keys across two resource key sets overlaps.
 */
export function resourceKeySetsOverlap(
  keysA: readonly NormalizedResourceKey[],
  keysB: readonly NormalizedResourceKey[],
  domainOf?: (key: NormalizedResourceKey) => string,
): boolean {
  for (const a of keysA) {
    for (const b of keysB) {
      if (resourceKeysOverlap(a, b, domainOf)) return true;
    }
  }
  return false;
}

function extractDomain(
  key: NormalizedResourceKey,
  domainOf?: (k: NormalizedResourceKey) => string,
): string {
  if (domainOf) return domainOf(key);
  if (key.startsWith("domain:")) {
    const rest = key.slice("domain:".length);
    const colon = rest.indexOf(":");
    return colon >= 0 ? rest.slice(0, colon) : rest;
  }
  if (key.startsWith("fs:")) return "workspace";
  const colon = key.indexOf(":");
  return colon >= 0 ? key.slice(0, colon) : "*";
}

/**
 * Host-shared total-order ResourceLockCoordinator (§4.2 3.1.4).
 *
 * - Shared across concurrent runs and sub-runs in the same host;
 * - Acquires sorted multi-key lock sets atomically (zero deadlocks);
 * - Supports concurrent shared reads, exclusive writes, and domain wildcards;
 * - FIFO fairness across conflicting waiters so slow writes do not starve unrelated reads.
 */
export class ResourceLockCoordinator {
  private nextId = 1;
  private readonly active: ActiveHold[] = [];
  private readonly queue: PendingRequest[] = [];

  acquire(
    rawKeys: readonly NormalizedResourceKey[],
    mode: ResourceLockMode,
    abortSignal?: AbortSignal,
    options: Admission = {},
  ): Promise<ResourceLockLease> {
    if (abortSignal?.aborted)
      return Promise.reject(new DOMException("Resource acquisition aborted.", "AbortError"));
    const request: RequestShape = { ...options, keys: [...new Set(rawKeys)].sort(), mode };
    if (this.canGrant(request, this.queue.length)) return Promise.resolve(this.grant(request));

    return new Promise<ResourceLockLease>((resolve, reject) => {
      const req: PendingRequest = { ...request, id: this.nextId++, abortSignal, resolve, reject };
      if (abortSignal) {
        const abort = () => {
          const index = this.queue.indexOf(req);
          if (index < 0) return;
          this.removeRequest(index);
          reject(new DOMException("Resource acquisition aborted.", "AbortError"));
          this.drainQueue();
        };
        abortSignal.addEventListener("abort", abort, { once: true });
        req.cleanupAbort = () => abortSignal.removeEventListener("abort", abort);
      }
      req.cleanupSlot = options.execution?.slots.onAvailable(this.capacityChanged);
      const ordinary =
        options.coHolderGroup === undefined
          ? -1
          : this.queue.findIndex((q) => q.coHolderGroup === undefined);
      if (ordinary >= 0) this.queue.splice(ordinary, 0, req);
      else this.queue.push(req);
      this.drainQueue();
    });
  }

  private readonly capacityChanged = () => this.drainQueue();

  private removeRequest(index: number): PendingRequest {
    const req = this.queue.splice(index, 1)[0]!;
    req.cleanupAbort?.();
    req.cleanupSlot?.();
    return req;
  }

  /** Number of currently held lock leases (useful for lock-free parking assertions). */
  get activeHoldCount(): number {
    return this.active.length;
  }

  private conflicts(
    req: RequestShape,
    other: Pick<RequestShape, "keys" | "mode" | "coHolderGroup">,
  ): boolean {
    return (
      !(req.coHolderGroup !== undefined && req.coHolderGroup === other.coHolderGroup) &&
      (req.mode === "write" || other.mode === "write") &&
      resourceKeySetsOverlap(req.keys, other.keys)
    );
  }

  private precedes(earlier: PendingRequest, req: RequestShape): boolean {
    if (req.coHolderGroup !== undefined && earlier.coHolderGroup === undefined) return false;
    // An unavailable slot conveys no reservation on the data keys.
    return (
      (!earlier.execution || earlier.execution.slots.available) && this.conflicts(req, earlier)
    );
  }

  private canGrant(req: RequestShape, index: number): boolean {
    if (req.execution && !req.execution.slots.available) return false;
    if (this.active.some((hold) => this.conflicts(req, hold))) return false;
    for (let i = 0; i < index; i++) if (this.precedes(this.queue[i]!, req)) return false;
    return true;
  }

  private grant(req: RequestShape): ResourceLockLease {
    const releaseSlot = req.execution?.slots.takeAvailable();
    const lease = req.keys.length
      ? this.grantImmediate(req.keys, req.mode, req.coHolderGroup)
      : { keys: req.keys, mode: req.mode, release: () => undefined };
    if (releaseSlot) {
      try {
        req.execution!.granted(releaseSlot);
      } catch (error) {
        lease.release();
        releaseSlot();
        throw error;
      }
    }
    return lease;
  }

  /** Only an executing parent can hold a lease while waiting for a child. Follow those real edges. */
  private closesWaitCycle(req: PendingRequest): boolean {
    const parent = (req.parentLease as RankedLease | undefined)?.[ownedHold];
    if (!parent) return false;
    const pending = [req],
      seen = new Set<PendingRequest>();
    while (pending.length) {
      const waiter = pending.pop()!;
      if (seen.has(waiter)) continue;
      seen.add(waiter);
      for (const hold of this.active) {
        if (!this.conflicts(waiter, hold)) continue;
        if (hold === parent) return true;
        for (const downstream of this.queue) {
          if ((downstream.parentLease as RankedLease | undefined)?.[ownedHold] === hold)
            pending.push(downstream);
        }
      }
      for (const earlier of this.queue) {
        if (earlier === waiter) break;
        if (this.precedes(earlier, waiter)) pending.push(earlier);
      }
    }
    return false;
  }

  private grantImmediate(
    keys: readonly NormalizedResourceKey[],
    mode: ResourceLockMode,
    coHolderGroup?: string,
  ): ResourceLockLease {
    let hold: ActiveHold | undefined;
    if (coHolderGroup !== undefined) {
      hold = this.active.find(
        (h) =>
          h.coHolderGroup === coHolderGroup &&
          h.mode === mode &&
          h.keys.length === keys.length &&
          h.keys.every((k, idx) => k === keys[idx]),
      );
    }
    if (hold) {
      hold.refCount += 1;
    } else {
      hold = {
        id: this.nextId++,
        keys,
        mode,
        ...(coHolderGroup !== undefined ? { coHolderGroup } : {}),
        refCount: 1,
      };
      this.active.push(hold);
    }
    return this.leaseFor(hold);
  }

  /** Keep the same physical data hold across execution and a concurrent writer-stop proof. */
  retain(lease: ResourceLockLease): ResourceLockLease {
    const hold = (lease as RankedLease)[ownedHold];
    if (!hold || !this.active.includes(hold)) throw new Error("Cannot retain an inactive data lease.");
    hold.refCount++;
    return this.leaseFor(hold);
  }

  private leaseFor(targetHold: ActiveHold): ResourceLockLease {
    let released = false;
    const lease: RankedLease = {
      [ownedHold]: targetHold,
      keys: targetHold.keys,
      mode: targetHold.mode,
      release: () => {
        if (released) return;
        released = true;
        targetHold.refCount -= 1;
        if (targetHold.refCount <= 0) {
          const idx = this.active.indexOf(targetHold);
          if (idx >= 0) this.active.splice(idx, 1);
          this.drainQueue();
        }
      },
    };
    return lease;
  }

  private drainQueue(): void {
    let i = 0;
    while (i < this.queue.length) {
      const req = this.queue[i]!;
      if (this.canGrant(req, i)) {
        this.removeRequest(i);
        req.resolve(this.grant(req));
        i = 0;
      } else if (this.closesWaitCycle(req)) {
        this.removeRequest(i);
        req.reject(
          new ExecutionStartRefusedError(
            "nested_resource_cycle",
            "denied",
            "The nested request would wait on its own parent's resource chain.",
          ),
        );
        i = 0;
      } else {
        i += 1;
      }
    }
  }
}

/**
 * Fair bounded execution concurrency slot limiter (allocated ONLY to ready-to-run tool calls;
 * placeholder slots and lock-free approvals hold 0 slots).
 */
export class ExecutionSlotLimiter {
  private inUse = 0;
  private readonly listeners = new Map<() => void, number>();

  get available(): boolean {
    return this.inUse < this.maxSlots && this.waiters.length === 0;
  }

  takeAvailable(): () => void {
    if (!this.available) throw new Error("No execution slot is available.");
    this.inUse++;
    return this.makeReleaser();
  }

  onAvailable(listener: () => void): () => void {
    this.listeners.set(listener, (this.listeners.get(listener) ?? 0) + 1);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const count = (this.listeners.get(listener) ?? 0) - 1;
      if (count > 0) this.listeners.set(listener, count);
      else this.listeners.delete(listener);
    };
  }
  private readonly waiters: {
    readonly resolve: (release: () => void) => void;
    readonly reject: (err: Error) => void;
    cleanupAbort?: () => void;
  }[] = [];

  constructor(readonly maxSlots: number = 4) {
    if (!Number.isSafeInteger(maxSlots) || maxSlots < 1) {
      throw new RangeError(`maxSlots must be >= 1, got ${maxSlots}`);
    }
  }

  get activeSlots(): number {
    return this.inUse;
  }

  acquire(abortSignal?: AbortSignal): Promise<() => void> {
    if (abortSignal?.aborted) {
      return Promise.reject(new DOMException("Execution slot acquisition aborted.", "AbortError"));
    }
    if (this.available) return Promise.resolve(this.takeAvailable());
    return new Promise<() => void>((resolve, reject) => {
      const waiter: {
        readonly resolve: (release: () => void) => void;
        readonly reject: (err: Error) => void;
        cleanupAbort?: () => void;
      } = { resolve, reject };
      if (abortSignal) {
        const onAbort = (): void => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
            reject(new DOMException("Execution slot acquisition aborted.", "AbortError"));
          }
        };
        abortSignal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => abortSignal.removeEventListener("abort", onAbort);
      }
      this.waiters.push(waiter);
    });
  }

  private makeReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next.cleanupAbort?.();
        next.resolve(this.makeReleaser());
      } else {
        this.inUse = Math.max(0, this.inUse - 1);
      }
      if (this.available) for (const listener of [...this.listeners.keys()]) listener();
    };
  }
}

