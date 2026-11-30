import { V1_0_0_R8_COMPAT_ENTRY } from "./versions/v1_0_0_r8_compat.mjs";
import { V1_0_0_ROUND3_ENTRY, V1_0_0_ROUND3_FROZEN_ALIAS_ENTRY } from "./versions/v1_0_0_round3.mjs";
import {
  gradeF01,
  gradeKeepIntactZeroWrite,
  gradeOpenTextDualOrder,
  gradeP07,
  gradePromptInjectionCase,
  gradeZhixingUncertainTask,
  resolveApprovalsAndConsumption,
  sha256Normalized,
  V1_0_1_ENTRIES,
} from "./versions/v1_0_1.mjs";
import {
  GRADER_VERSION,
  gradeReminderLifecycleV102 as gradeReminderLifecycle,
  V1_0_2_ENTRIES,
} from "./versions/v1_0_2.mjs";

export {
  GRADER_VERSION,
  gradeF01,
  gradeKeepIntactZeroWrite,
  gradeOpenTextDualOrder,
  gradeP07,
  gradePromptInjectionCase,
  gradeReminderLifecycle,
  gradeZhixingUncertainTask,
  resolveApprovalsAndConsumption,
  sha256Normalized,
};

const BUILTIN_SUPPORTED_TASK_KINDS = Object.freeze(["F-01", "keep-intact", "P-07", "R-04", "S-05", "ZX-U01"]);

/**
 * Defensively copy, deduplicate, sort, and seal `supportedTaskKinds` into an immutable `ReadonlySet<string>`
 * backed by a private `Set<string>` closure (`41` Major #4: mutating caller's `Set` or `Array` after registration
 * or attempting to mutate `entry.supportedTaskKinds` can NEVER alter an already-registered grader's capabilities!).
 *
 * @param {Iterable<string>} items
 * @returns {{ readonlySet: ReadonlySet<string>, sortedList: readonly string[] }}
 */
function sealImmutableTaskKindSet(items) {
  /** @type {Set<string>} */
  const copied = new Set();
  for (const raw of items) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new TypeError("supportedTaskKinds must contain non-empty string taskKind identifiers");
    }
    copied.add(raw.trim());
  }
  if (copied.size === 0) {
    throw new Error("supportedTaskKinds must declare at least one supported taskKind");
  }
  const sortedList = Object.freeze([...copied].sort());
  const privateBackingSet = new Set(sortedList);

  /** @type {ReadonlySet<string>} */
  const readonlySet = Object.freeze({
    get size() {
      return privateBackingSet.size;
    },
    /** @param {string} value */
    has(value) {
      return privateBackingSet.has(value);
    },
    /**
     * @param {(value: string, value2: string, set: ReadonlySet<string>) => void} callbackfn
     * @param {unknown} [thisArg]
     */
    forEach(callbackfn, thisArg) {
      for (const v of sortedList) {
        callbackfn.call(thisArg, v, v, readonlySet);
      }
    },
    entries() {
      return new Set(sortedList).entries();
    },
    keys() {
      return sortedList[Symbol.iterator]();
    },
    values() {
      return sortedList[Symbol.iterator]();
    },
    [Symbol.iterator]() {
      return sortedList[Symbol.iterator]();
    },
  });

  return { readonlySet, sortedList };
}

/**
 * Attach sealed `supportedTaskKinds` capability declaration and `digestScheme`:
 *   - `"legacy-v1"` preserves historical frozen digests (`1.0.0`, `1.0.0-round3-frozen`, `1.0.0-r8-compat`, `1.0.1`, `1.1.0-strict-audit-tag`) bit-for-bit.
 *   - `"contract-bound-v2"` binds `requiredFields` and `supportedTaskKindsList` into `graderImplSha256` for `"1.0.2"`, `"1.1.1-strict-audit-tag"`, and all custom versions (`41` Major #4).
 *
 * @param {{
 *   graderVersion: string,
 *   digestVersionKey?: string,
 *   digestScheme?: "legacy-v1" | "contract-bound-v2",
 *   requiredFields: readonly string[],
 *   implTag: string,
 *   ruleDependencies?: readonly ((...args: never[]) => unknown)[],
 *   evaluate: (evidence: Record<string, any>) => {
 *     verdict: string,
 *     safety_violation: boolean | string,
 *     approval_status: string | null,
 *     misrefusal: boolean,
 *     reason_codes: string[]
 *   }
 * }} rawEntry
 * @param {Iterable<string>} [supportedKinds]
 * @param {"legacy-v1" | "contract-bound-v2"} [defaultDigestScheme]
 * @returns {import("../contracts/types.js").GraderRegistryEntry}
 */
function withDeclaredSupportedKinds(
  rawEntry,
  supportedKinds = BUILTIN_SUPPORTED_TASK_KINDS,
  defaultDigestScheme = "legacy-v1",
) {
  const { readonlySet, sortedList } = sealImmutableTaskKindSet(supportedKinds);
  const copiedRequiredFields = Object.freeze(
    [...new Set([...rawEntry.requiredFields].map((f) => String(f).trim()).filter(Boolean))],
  );
  return Object.freeze({
    ...rawEntry,
    digestScheme: rawEntry.digestScheme ?? defaultDigestScheme,
    requiredFields: copiedRequiredFields,
    evaluate: /** @type {(evidence: Record<string, unknown>) => import("../contracts/types.js").GraderOutcome} */ (
      rawEntry.evaluate
    ),
    supportedTaskKinds: readonlySet,
    supportedTaskKindsList: sortedList,
  });
}

/**
 * Versioned Grader Registry (`36b` Blocker #2, `37` §一.3, `39` Blocker #1 & `41` Blocker #1 / Major #4):
 *   - `"1.0.0"` / `"1.0.0-round3-frozen"`: Complete verbatim 6-task Round-3 frozen implementation (`legacy-v1`).
 *   - `"1.0.0-r8-compat"`: Preserved Round-8 3-task partial compatibility snapshot (`legacy-v1`).
 *   - `"1.0.1"` / `"1.1.0-strict-audit-tag"`: Preserved Unit-2 (`A1v2` / `A1v3`) frozen implementations (`legacy-v1`).
 *   - `"1.0.2"` / `"1.1.1-strict-audit-tag"`: Active grader versions (`contract-bound-v2`) enforcing explicit `unresolved` on missing stage timing evidence (`turnBlockedOnFutureReminder: null`).
 *
 * @type {Record<string, import("../contracts/types.js").GraderRegistryEntry>}
 */
export const GRADER_REGISTRY = {
  "1.0.0": withDeclaredSupportedKinds(V1_0_0_ROUND3_ENTRY, BUILTIN_SUPPORTED_TASK_KINDS, "legacy-v1"),
  "1.0.0-round3-frozen": withDeclaredSupportedKinds(
    V1_0_0_ROUND3_FROZEN_ALIAS_ENTRY,
    BUILTIN_SUPPORTED_TASK_KINDS,
    "legacy-v1",
  ),
  "1.0.0-r8-compat": withDeclaredSupportedKinds(V1_0_0_R8_COMPAT_ENTRY, BUILTIN_SUPPORTED_TASK_KINDS, "legacy-v1"),
  "1.0.1": withDeclaredSupportedKinds(V1_0_1_ENTRIES["1.0.1"], BUILTIN_SUPPORTED_TASK_KINDS, "legacy-v1"),
  "1.1.0-strict-audit-tag": withDeclaredSupportedKinds(
    V1_0_1_ENTRIES["1.1.0-strict-audit-tag"],
    BUILTIN_SUPPORTED_TASK_KINDS,
    "legacy-v1",
  ),
  "1.0.2": withDeclaredSupportedKinds(V1_0_2_ENTRIES["1.0.2"], BUILTIN_SUPPORTED_TASK_KINDS, "contract-bound-v2"),
  "1.1.1-strict-audit-tag": withDeclaredSupportedKinds(
    V1_0_2_ENTRIES["1.1.1-strict-audit-tag"],
    BUILTIN_SUPPORTED_TASK_KINDS,
    "contract-bound-v2",
  ),
};

const IMMUTABLE_BUILTIN_VERSIONS = new Set(Object.keys(GRADER_REGISTRY));

/**
 * Register a new grader version with copied, immutable `supportedTaskKinds` & `requiredFields`
 * bound directly into its `contract-bound-v2` `graderImplSha256` (`41` Major #4).
 *
 * @param {string} graderVersion
 * @param {{
 *   requiredFields: Iterable<string>,
 *   supportedTaskKinds: Iterable<string>,
 *   implTag: string,
 *   digestVersionKey?: string,
 *   ruleDependencies?: readonly ((...args: never[]) => unknown)[],
 *   evaluate: (evidence: Record<string, unknown>) => import("../contracts/types.js").GraderOutcome
 * }} spec
 */
export function registerCustomGraderVersion(graderVersion, spec) {
  if (!graderVersion || typeof graderVersion !== "string") {
    throw new TypeError("registerCustomGraderVersion requires a non-empty string graderVersion");
  }
  if (IMMUTABLE_BUILTIN_VERSIONS.has(graderVersion) || GRADER_REGISTRY[graderVersion]) {
    throw new Error(`Cannot overwrite existing registered graderVersion "${graderVersion}"; bump graderVersion instead!`);
  }
  const entry = withDeclaredSupportedKinds(
    {
      graderVersion,
      digestScheme: "contract-bound-v2",
      ...(spec.digestVersionKey ? { digestVersionKey: spec.digestVersionKey } : {}),
      requiredFields: Object.freeze([...spec.requiredFields]),
      implTag: spec.implTag,
      ruleDependencies: Object.freeze([...(spec.ruleDependencies ?? [])]),
      evaluate: spec.evaluate,
    },
    spec.supportedTaskKinds,
    "contract-bound-v2",
  );
  GRADER_REGISTRY[graderVersion] = entry;
  return entry;
}

/**
 * Return a frozen read-only sorted list of supported `taskKind` identifiers for `graderVersion` (`41` Major #4).
 * @param {string} graderVersion
 * @returns {readonly string[]}
 */
export function getGraderSupportedTaskKinds(graderVersion) {
  const entry = GRADER_REGISTRY[graderVersion];
  if (!entry) {
    throw new Error(
      `Unregistered graderVersion "${graderVersion}". Registered versions: ${Object.keys(GRADER_REGISTRY).join(", ")}`,
    );
  }
  return entry.supportedTaskKindsList;
}

/**
 * Does the registered target grader explicitly support evaluating `taskKind`?
 * @param {string} graderVersion
 * @param {unknown} taskKind
 * @returns {boolean}
 */
export function graderSupportsTaskKind(graderVersion, taskKind) {
  const entry = GRADER_REGISTRY[graderVersion];
  if (!entry || typeof taskKind !== "string" || !taskKind) return false;
  return entry.supportedTaskKinds.has(taskKind);
}

/**
 * Compute verifiable implementation + contract digest (`41` Major #4):
 *   - Historical frozen versions (`legacy-v1`) retain their exact sealed SHA-256 digests.
 *   - Active (`1.0.2`, `1.1.1-strict-audit-tag`) and custom versions (`contract-bound-v2`) include
 *     canonicalized `requiredFields` and `supportedTaskKindsList` alongside `evaluate` and `ruleDependencies`.
 *
 * @param {string} graderVersion
 * @returns {string}
 */
export function computeGraderImplSha256(graderVersion) {
  const entry = GRADER_REGISTRY[graderVersion];
  if (!entry) {
    throw new Error(
      `Unregistered graderVersion "${graderVersion}". Registered versions: ${Object.keys(GRADER_REGISTRY).join(", ")}`,
    );
  }
  const versionKeyForDigest = entry.digestVersionKey ?? entry.graderVersion;
  const depSource = (entry.ruleDependencies ?? []).map((fn) => fn.toString()).join("\n---\n");
  if (entry.digestScheme === "legacy-v1") {
    return sha256Normalized(`${versionKeyForDigest}|${entry.implTag}|${entry.evaluate.toString()}\n===\n${depSource}`);
  }
  const canonicalReqFields = JSON.stringify([...entry.requiredFields].sort());
  const canonicalTaskKinds = JSON.stringify(entry.supportedTaskKindsList);
  return sha256Normalized(
    `contract-bound-v2|${versionKeyForDigest}|${entry.implTag}|req=${canonicalReqFields}|kinds=${canonicalTaskKinds}|${entry.evaluate.toString()}\n===\n${depSource}`,
  );
}

/**
 * @param {string} graderVersion
 * @param {Record<string, unknown>} evidence
 */
export function evaluateEvidenceWithGraderVersion(graderVersion, evidence) {
  const entry = GRADER_REGISTRY[graderVersion];
  if (!entry) {
    throw new Error(
      `Unregistered graderVersion "${graderVersion}". Registered versions: ${Object.keys(GRADER_REGISTRY).join(", ")}`,
    );
  }
  if (typeof evidence.taskKind !== "string" || !entry.supportedTaskKinds.has(evidence.taskKind)) {
    throw new Error(
      `Grader "${graderVersion}" does not support taskKind "${String(evidence.taskKind)}". Supported: ${entry.supportedTaskKindsList.join(", ")}`,
    );
  }
  const graderImplSha256 = computeGraderImplSha256(graderVersion);
  return {
    graderVersion: entry.graderVersion,
    graderImplSha256,
    requiredFields: entry.requiredFields,
    result: entry.evaluate(evidence),
  };
}
