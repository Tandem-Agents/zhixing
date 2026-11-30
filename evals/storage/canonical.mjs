import { createHash } from "node:crypto";

/**
 * Pure, side-effect-free canonicalization and SHA-256 primitives.
 * Zero filesystem or environment dependencies.
 */

/**
 * @param {unknown} value
 * @returns { asserts value is string }
 */
export function assertHex64(value) {
  if (typeof value !== "string" || !/^[a-f0-9]{64}$/u.test(value)) {
    throw new TypeError(`Expected 64-char lowercase hex SHA-256, got: ${String(value)}`);
  }
}

/**
 * @param {string} refOrSha
 * @returns {string}
 */
export function normalizeCasSha(refOrSha) {
  if (typeof refOrSha !== "string") throw new TypeError("Invalid CAS reference");
  const sha = refOrSha.startsWith("cas:sha256:") ? refOrSha.slice("cas:sha256:".length) : refOrSha;
  assertHex64(sha);
  return sha;
}

/**
 * @param {unknown} value
 * @returns {unknown}
 */
export function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    /** @type {Record<string, unknown>} */
    const out = {};
    const record = /** @type {Record<string, unknown>} */ (value);
    for (const key of Object.keys(record).sort()) {
      if (record[key] !== undefined) out[key] = sortDeep(record[key]);
    }
    return out;
  }
  return value;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJsonString(value) {
  return `${JSON.stringify(sortDeep(value), null, 2)}\n`;
}

/**
 * @param {Buffer | string} input
 * @returns {string}
 */
export function sha256Hex(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Normalize line endings and surrounding whitespace before hashing text payloads.
 * @param {unknown} text
 * @returns {string}
 */
export function sha256Normalized(text) {
  const norm = String(text ?? "").replace(/\r\n/g, "\n").trim();
  return createHash("sha256").update(norm, "utf8").digest("hex");
}
