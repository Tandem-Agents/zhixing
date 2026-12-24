import { randomUUID } from "node:crypto";
import { ExecutionStartRefusedError, type JournalPort, type JournalRunSnapshot, type NormalizedResourceKey } from "./contracts.js";
import { assertToolCapacity, RUN_LIMITS } from "./run-limits.js";
import { sleepAbortable } from "./retry-and-budget.js";
import { racePromiseWithAbortSignal } from "./stream-consumer.js";

export function nestedCycleError() {
  return new ExecutionStartRefusedError(
    "nested_resource_cycle", "denied", "A nested call would wait on its own parent's resource chain.",
  );
}

export type ResourceLockMode = "read" | "write";

export interface ResourceLockLease {
  readonly keys: readonly NormalizedResourceKey[];
  readonly mode: ResourceLockMode;
  release(): void;
}

// A live journal keeps its local queue (including late writers) reachable. An authority
// name alone must not keep old journals, engines or their recovery state alive.
type PolicyReader = WeakRef<(id: string) => import("./run-spec.js").ParentAuthority | undefined>;

interface JournalResources {
  authorityId?: string;
  pendingIO?: Map<string, Set<Promise<unknown>>>;
  /** Only live submissions, shared by local drivers of the same ledger. */
  pendingControls?: Map<string, Set<Promise<void>>>;
  /** Route a committed control to its in-process driver even while an acknowledgement is pending. */
  controls?: Map<string, {
    commit(state: import("./journal-state-reducer.js").ReducedRunJournalState): void;
    retire(epoch: number): void;
  }>;
  locks?: ResourceLockCoordinator;
  /** Readers of live policy bindings; the ledger remains the epoch authority. */
  policies?: Set<PolicyReader>;
  /** The last local terminal consumer can request retirement at the current ledger cut. */
  retainEphemeral?: (runId: string) => (() => boolean) | undefined;
  memoryBudget?: (create: (rows: Map<string, import("./journal-state-reducer.js").ReducedRunJournalState>,
    track: import("./memory-journal.js").MemoryJournal["trackLocalAttempt"]) =>
      import("./budget-lineage.js").MemoryBudgetOwners) => import("./budget-lineage.js").MemoryBudgetOwners;
}
const retiredReaders = new FinalizationRegistry<{ readers: WeakRef<Set<PolicyReader>>; reader: PolicyReader }>(
  ({ readers, reader }) => readers.deref()?.delete(reader),
);

export function registerPolicyReader(resources: JournalResources, reader: PolicyReader) {
  const readers = resources.policies ??= new Set();
  const live = reader.deref();
  if (!live || readers.has(reader)) return;
  readers.add(reader);
  retiredReaders.register(live, { readers: new WeakRef(readers), reader });
}

const ports = new WeakMap<JournalPort, JournalResources>();
const named = new Map<string, WeakRef<JournalResources>>();
const retired = new FinalizationRegistry<string>(id => {
  if (!named.get(id)?.deref()) named.delete(id);
});

/** A declared identity may be absent but can never contradict a receipt. */
export function verifiedAuthority(...ids: (string | undefined)[]): string | undefined {
  const id = ids.find(value => value !== undefined);
  if (ids.some(value => value !== undefined && value !== id))
    throw new TypeError("The declared storage authority does not match the ledger.");
  return id;
}

export function journalResources(journal: JournalPort, confirmedId?: string): JournalResources {
  const cached = ports.get(journal);
  const id = verifiedAuthority(confirmedId, journal.authorityId, cached?.authorityId);
  if (cached && (id === undefined || cached.authorityId === id)) return cached;
  let shared = id === undefined ? undefined : named.get(id)?.deref();
  if (!shared) {
    shared = cached ?? {};
    if (id !== undefined) {
      shared.authorityId = id;
      named.set(id, new WeakRef(shared));
      retired.register(shared, id);
    }
  } else if (cached?.locks && !journal.tryAcquireExecutionSlot) {
    selectLocks(shared, cached.locks);
  }
  ports.set(journal, shared);
  return shared;
}

/** A read or slot withdrawal can outlive the driver that started it.
 * Keep it with its ledger and run, independently of the driver and its observers. */
export function trackRunIO<T>(journal: JournalPort, runId: string, work: Promise<T>): Promise<T> {
  const runs = journalResources(journal).pendingIO ??= new Map();
  let pending = runs.get(runId);
  if (!pending) runs.set(runId, pending = new Set());
  if (pending.has(work)) return work;
  pending.add(work);
  const done = () => {
    pending.delete(work);
    if (!pending.size) runs.delete(runId);
  };
  void work.then(done, done);
  return work;
}

/** The issuer consumes the operation's value or error. Handback only joins its lifetime. */
export async function drainRunIO(journal: JournalPort, runId: string): Promise<void> {
  const pending = ports.get(journal)?.pendingIO?.get(runId);
  if (pending) await Promise.allSettled(pending);
}

export function inheritRunIO(journal: JournalPort, parentId: string, childId: string): void {
  const pending = ports.get(journal)?.pendingIO?.get(childId);
  if (pending) for (const work of pending) trackRunIO(journal, parentId, work);
}

export function journalAuthority(journal: JournalPort): string | JournalPort {
  return ports.get(journal)?.authorityId ?? journal.authorityId ?? journal;
}

function selectLocks(shared: JournalResources, locks: ResourceLockCoordinator) {
  if (shared.locks && shared.locks !== locks)
    throw new TypeError("This journal authority is already bound to another resource lock coordinator.");
  shared.locks = locks;
}

// A caller can select a local coordinator before its first receipt identifies
// the ledger. Only an opaque, cloneable reference crosses the adapter.
const lockIds = new WeakMap<ResourceLockCoordinator, string>();
const coordinators = new Map<string, WeakRef<ResourceLockCoordinator>>();
const retiredLocks = new FinalizationRegistry<string>(id => { coordinators.delete(id); });
export function lockCoordinatorId(locks: ResourceLockCoordinator): string {
  let id = lockIds.get(locks);
  if (!id) {
    id = randomUUID();
    lockIds.set(locks, id);
    coordinators.set(id, new WeakRef(locks));
    retiredLocks.register(locks, id);
  }
  return id;
}

export function selectOpeningLocks(journal: JournalPort, authorityId: string, id: string): void {
  const locks = coordinators.get(id)?.deref();
  if (!locks) throw new TypeError("The selected local resource coordinator is no longer available.");
  selectLocks(journalResources(journal, authorityId), locks);
}

export function writerKey(runId: string, callKey: string): string {
  return JSON.stringify([runId, callKey]);
}

/** The causal target is also the authorization and receipt boundary. Only the
 * physical lease is omitted when another authority owns exclusion. */
export function localLockKeys(scope: {
  readonly targetResources: readonly NormalizedResourceKey[];
  readonly ownerSerialized?: boolean;
  readonly foreground?: boolean;
}) {
  return scope.ownerSerialized || scope.foreground ? [] : scope.targetResources;
}

const executingCalls = new WeakMap<ResourceLockLease, string>();
// A file grant exists before the port's acknowledgement. Publish its idempotent
// withdrawal to the pending claimant without waiting for that acknowledgement.
export const onSlotGrant = Symbol("onSlotGrant");

/** The ordinary execution slot ends independently of a late writer's data lease. */
export async function acquireExecution(
  coordinator: ResourceLockCoordinator,
  keys: readonly NormalizedResourceKey[],
  mode: ResourceLockMode,
  signal: AbortSignal,
  options: {
    readonly slots?: ExecutionSlotLimiter;
    readonly parentLease?: ResourceLockLease;
    readonly prepare?: () => Promise<void>;
    readonly beforeWait?: () => Promise<void>;
    readonly retained?: () => ResourceLockLease | undefined;
    readonly tryAcquireExecutionSlot?: JournalPort["tryAcquireExecutionSlot"];
    readonly ownsPendingStart?: (callKey: string) => boolean;
    readonly conflictDomain: string;
    readonly replay?: { readonly writerEpoch: number; readonly effectIdempotencyKey: string };
    readonly runId: string;
    readonly callKey: string;
    readonly writerEpoch: number;
    readonly toolName: string;
  },
): Promise<{ lease: ResourceLockLease; releaseSlot: () => void | Promise<void> }> {
  const { slots, parentLease, tryAcquireExecutionSlot, runId, callKey, writerEpoch, toolName } = options;
  const parentCallKey = parentLease && executingCalls.get(parentLease);
  const covered = parentCallKey !== undefined && mode === "read" && parentLease?.mode === "read" &&
    resourceKeysWithin(parentLease.keys, keys);
  signal.throwIfAborted();
  const sharedLeaf = !!tryAcquireExecutionSlot && parentCallKey !== undefined && !covered;
  const segmentId = tryAcquireExecutionSlot && !covered ? randomUUID() : undefined;
  // A file-backed child cannot join a local wait queue before publishing
  // its dependency. The journal already checks active and historical writers.
  if (keys.length && options.prepare && !sharedLeaf) {
    await racePromiseWithAbortSignal(options.prepare(), signal);
    signal.throwIfAborted();
  }
  let beforeWait = options.beforeWait;
  let withdraw: (() => Promise<void>) | undefined;
  const register = (release: () => Promise<void>) => {
    if (signal.aborted) void release().catch(() => undefined);
    else withdraw = release;
  };
  try {
    for (let delay = 10; ; delay = Math.min(100, delay * 2)) {
      let lease: ResourceLockLease | undefined;
      let releaseLocal: (() => void) | undefined;
      let granted = false;
      let unclaimed: (() => Promise<void>) | undefined;
      try {
        const held = options.retained?.();
        if (held) {
          releaseLocal = await slots?.acquire(signal);
          if (options.retained?.() !== held) continue;
          lease = coordinator.retain(held);
        } else {
          const admission: Admission = {
            parentLease,
            execution: slots && { slots, granted: release => { releaseLocal = release; } },
          };
          if (sharedLeaf || beforeWait) lease = coordinator.tryLocal({ keys, mode, ...admission });
          if (!lease && !sharedLeaf) {
            if (beforeWait) {
              await beforeWait();
              beforeWait = undefined;
            }
            lease = await coordinator.acquire(keys, mode, signal, admission);
          }
        }
        if (lease && slots && !releaseLocal) throw new ExecutionStartRefusedError(
          "execution_slot_unavailable", "denied", "The resource coordinator did not grant execution capacity.",
        );
        signal.throwIfAborted();
        let releaseShared: (() => Promise<void>) | undefined;
        if (tryAcquireExecutionSlot && !covered) {
          const request = {
            kind: "tool" as const, runId, callKey, writerEpoch, toolName,
            [onSlotGrant](release: () => Promise<void>) {
              if (signal.aborted) void release().catch(() => undefined);
              else unclaimed = release;
            },
            // A lock-free segment still owns capacity and can lend it to its child.
            resources: {
              keys, mode, conflictDomain: options.conflictDomain, parentCallKey, replay: options.replay, segmentId,
              ownsPendingStart: options.ownsPendingStart,
              ...(sharedLeaf ? { waiting: {
                register,
                ...(!lease ? { localBlockers: () => coordinator.localBlockers(keys, mode, parentLease!) } : {}),
              } } : {}),
            },
          };
          const probe = tryAcquireExecutionSlot(request);
          const result = await racePromiseWithAbortSignal(probe, signal);
          if (result.aborted || signal.aborted) {
            if (!unclaimed) void probe.then(release => release?.()).catch(() => undefined);
            signal.throwIfAborted();
          }
          if (!result.aborted) releaseShared = result.value;
          if (releaseShared) withdraw = undefined;
        }
        if (!lease && releaseShared) await releaseShared();
        if (lease && (!tryAcquireExecutionSlot || covered || releaseShared)) {
          granted = true;
          const active = lease;
          const holder = (active as RankedLease)[ownedHold];
          if (holder) holder.segmentId = segmentId;
          executingCalls.set(active, callKey);
          return {
            lease: active,
            releaseSlot: () => {
              executingCalls.delete(active);
              if (holder && holder.segmentId === segmentId) holder.segmentId = undefined;
              releaseLocal?.();
              return releaseShared?.();
            },
          };
        }
      } finally {
        if (!granted) {
          void unclaimed?.().catch(() => undefined);
          lease?.release();
          releaseLocal?.();
        }
      }
      if (beforeWait) {
        await beforeWait();
        beforeWait = undefined;
      }
      await sleepAbortable(delay, signal);
    }
  } finally {
    await withdraw?.();
  }
}

interface ActiveHold {
  readonly id: number;
  segmentId?: string;
  readonly keys: readonly NormalizedResourceKey[];
  readonly mode: ResourceLockMode;
  readonly coHolderGroup?: string | object;
  refCount: number;
}

const ownedHold = Symbol("resource hold");
type RankedLease = ResourceLockLease & { readonly [ownedHold]?: ActiveHold };
interface Admission {
  readonly coHolderGroup?: string | object;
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

/** A concrete key can be covered by a wildcard, never the converse. */
export function resourceKeysWithin(
  ceiling: readonly NormalizedResourceKey[], targets: readonly NormalizedResourceKey[],
): boolean {
  return targets.length > 0 && targets.every(key => ceiling.some(bound =>
    bound === key || bound === "*" || bound === "domain:*:*" ||
    (isDomainWildcardKey(bound) && extractDomain(bound) === extractDomain(key))));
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

type ResourceClaim = Pick<ResourceLockLease, "mode" | "keys">;
export function resourcesConflict(a: ResourceClaim, b: ResourceClaim): boolean {
  return (a.mode === "write" || b.mode === "write") && resourceKeySetsOverlap(a.keys, b.keys);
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
      resourcesConflict(req, other)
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

  /** Test admission without entering a queue or waiting under a partial grant. */
  tryLocal(request: RequestShape): ResourceLockLease | undefined {
    return this.canGrant(request, this.queue.length) ? this.grant(request) : undefined;
  }

  /** Follow the actual holders, their waiting children and prior blockers.
   * A local chain may end at a file-backed owner in another run. */
  private blockers(request: RequestShape): Set<ActiveHold> {
    const holds = new Set<ActiveHold>();
    const pending = new Set([request]);
    for (const waiter of pending) {
      for (const hold of this.active) {
        if (holds.has(hold) || !this.conflicts(waiter, hold)) continue;
        holds.add(hold);
        for (const downstream of this.queue) {
          if ((downstream.parentLease as RankedLease | undefined)?.[ownedHold] === hold)
            pending.add(downstream);
        }
      }
      for (const earlier of this.queue) {
        if (earlier === waiter) break;
        if (this.precedes(earlier, waiter)) pending.add(earlier);
      }
    }
    return holds;
  }

  private closesWaitCycle(req: PendingRequest): boolean {
    const parent = (req.parentLease as RankedLease | undefined)?.[ownedHold];
    return !!parent && this.blockers(req).has(parent);
  }

  localBlockers(keys: readonly NormalizedResourceKey[], mode: ResourceLockMode, parentLease: ResourceLockLease) {
    const holds = this.blockers({ keys, mode, parentLease });
    const parent = (parentLease as RankedLease)[ownedHold];
    if (parent && holds.has(parent)) throw nestedCycleError();
    return [...holds].flatMap(hold => hold.segmentId ? [hold.segmentId] : []);
  }

  private grantImmediate(
    keys: readonly NormalizedResourceKey[],
    mode: ResourceLockMode,
    coHolderGroup?: string | object,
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
        req.reject(nestedCycleError());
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
  protected parent?: ExecutionSlotLimiter;
  private unsubscribe?: () => void;

  constructor(protected ceiling: number = RUN_LIMITS.maxConcurrentTools) {
    assertToolCapacity(ceiling);
  }

  get maxSlots(): number {
    return this.ceiling;
  }

  get available(): boolean {
    return this.inUse < this.maxSlots && (!this.parent || this.parent.available);
  }

  // The resource coordinator probes and charges the entire path without yielding.
  takeAvailable(): () => void {
    if (!this.available) throw new Error("No execution slot is available.");
    for (let node: ExecutionSlotLimiter | undefined = this; node; node = node.parent) node.inUse++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.release(1);
    };
  }

  protected release(count: number): void {
    this.inUse -= count;
    if (this.parent) this.parent.release(count);
    else this.notify();
  }

  private readonly notify = () => {
    if (this.available) for (const listener of [...this.listeners.keys()]) listener();
  };

  protected unlinkParent(): void {
    const parent = this.parent;
    if (!parent) return;
    this.parent = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.inUse) parent.release(this.inUse);
    this.notify();
  }

  onAvailable(listener: () => void): () => void {
    this.unsubscribe ??= this.parent?.onAvailable(this.notify);
    this.listeners.set(listener, (this.listeners.get(listener) ?? 0) + 1);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const count = (this.listeners.get(listener) ?? 0) - 1;
      if (count > 0) this.listeners.set(listener, count);
      else this.listeners.delete(listener);
      if (!this.listeners.size) {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
      }
    };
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
      const onAbort = () => {
        remove();
        reject(new DOMException("Execution slot acquisition aborted.", "AbortError"));
      };
      const remove = this.onAvailable(() => {
        if (!this.available || abortSignal?.aborted) return;
        remove();
        abortSignal?.removeEventListener("abort", onAbort);
        resolve(this.takeAvailable());
      });
      abortSignal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

// Sharing follows the journal authority, never a budget lease or a process-wide quota.
type Authority = string | JournalPort;
const liveSlots = new Map<Authority, Map<string, RunExecutionSlots>>();

export class RunExecutionSlots extends ExecutionSlotLimiter {
  private users = 0;
  protected declare parent?: RunExecutionSlots;

  constructor(private readonly authority: Authority, private readonly runId: string, ceiling?: number) {
    super(ceiling);
  }

  /** Only active drivers and their foreground descendants keep a scope alive. */
  enter(parentId?: string, ancestors?: readonly JournalRunSnapshot[]): RunExecutionSlots {
    const active = liveSlots.get(this.authority) ?? new Map<string, RunExecutionSlots>();
    let parent = !ancestors && parentId !== undefined ? active.get(parentId) : undefined;
    for (const snap of ancestors?.toReversed() ?? []) {
      parent = active.get(snap.runId) ?? new RunExecutionSlots(this.authority, snap.runId,
        snap.persistedSpec?.limits?.maxConcurrentTools).attach(active, parent);
    }
    const scope = active.get(this.runId) ?? this.attach(active, parent);
    scope.ceiling = Math.min(scope.ceiling, this.ceiling);
    scope.users++;
    liveSlots.set(this.authority, active);
    return scope;
  }

  private attach(active: Map<string, RunExecutionSlots>, parent?: RunExecutionSlots): this {
    if (parent) parent.users++;
    this.parent = parent;
    active.set(this.runId, this);
    return this;
  }

  static promote(journal: JournalPort, runId: string): void {
    liveSlots.get(journalAuthority(journal))?.get(runId)?.detach();
  }

  private detach(): void {
    const parent = this.parent;
    this.unlinkParent();
    parent?.leave();
  }

  leave(): void {
    this.users--;
    this.retireIfIdle();
  }

  protected override release(count: number): void {
    super.release(count);
    this.retireIfIdle();
  }

  private retireIfIdle(): void {
    if (this.users || this.activeSlots) return;
    const active = liveSlots.get(this.authority);
    if (active?.get(this.runId) !== this) return;
    active.delete(this.runId);
    if (!active.size) liveSlots.delete(this.authority);
    this.detach();
  }
}

