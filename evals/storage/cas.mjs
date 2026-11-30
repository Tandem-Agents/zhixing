import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  assertHex64,
  canonicalJsonString,
  normalizeCasSha,
  sha256Hex,
  sha256Normalized,
  sortDeep,
} from "./canonical.mjs";

export {
  assertHex64,
  canonicalJsonString,
  normalizeCasSha,
  sha256Hex,
  sha256Normalized,
  sortDeep,
};

/**
 * Content-Addressable Store (CAS) under `<EVAL_ROOT>/cas/sha256/<aa>/<sha256>`.
 *
 * Read operations (`has`, `getBytes`, `getJson`, `blobPath`) are strictly zero-write
 * and NEVER create directories on disk. Directories are created lazily ONLY inside `putBytes`.
 */
export class ContentAddressableStore {
  /**
   * @param {string} evalRoot
   * @param {{ readOnly?: boolean }} [options]
   */
  constructor(evalRoot, options = {}) {
    if (!evalRoot || typeof evalRoot !== "string") {
      throw new TypeError("ContentAddressableStore requires an explicit evalRoot path");
    }
    this.evalRoot = path.resolve(evalRoot);
    this.readOnly = Boolean(options.readOnly);
    this.casRoot = path.join(this.evalRoot, "cas", "sha256");
    this.stagingRoot = path.join(this.evalRoot, "cas", ".staging");
  }

  /**
   * @param {string} sha256
   * @returns {string}
   */
  blobPath(sha256) {
    assertHex64(sha256);
    return path.join(this.casRoot, sha256.slice(0, 2), sha256);
  }

  /**
   * @param {string} sha256
   * @returns {boolean}
   */
  has(sha256) {
    assertHex64(sha256);
    const p = this.blobPath(sha256);
    if (!fs.existsSync(p)) return false;
    const diskSha = createHash("sha256").update(fs.readFileSync(p)).digest("hex");
    return diskSha === sha256;
  }

  /**
   * @param {Buffer | string} input
   */
  putBytes(input) {
    if (this.readOnly) {
      throw new Error("ContentAddressableStore is opened in readOnly mode; putBytes is forbidden");
    }
    const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
    const expectedSha = createHash("sha256").update(buf).digest("hex");
    const finalPath = this.blobPath(expectedSha);
    if (fs.existsSync(finalPath)) {
      const existingSha = createHash("sha256").update(fs.readFileSync(finalPath)).digest("hex");
      if (existingSha === expectedSha) {
        return { sha256: expectedSha, ref: `cas:sha256:${expectedSha}`, bytes: buf.byteLength, path: finalPath };
      }
      throw new Error(`CAS corruption detected at ${finalPath}: expected ${expectedSha}, got ${existingSha}`);
    }

    fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    fs.mkdirSync(this.stagingRoot, { recursive: true });
    const stagePath = path.join(this.stagingRoot, `${expectedSha}-${randomUUID()}.tmp`);
    try {
      const fd = fs.openSync(stagePath, "w", 0o600);
      try {
        fs.writeFileSync(fd, buf);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      const readback = fs.readFileSync(stagePath);
      const readbackSha = createHash("sha256").update(readback).digest("hex");
      if (readback.byteLength !== buf.byteLength || readbackSha !== expectedSha) {
        throw new Error(`CAS readback verification failed for ${expectedSha}`);
      }
      try {
        fs.renameSync(stagePath, finalPath);
      } catch (err) {
        if (!fs.existsSync(finalPath)) throw err;
        const concurrentSha = createHash("sha256").update(fs.readFileSync(finalPath)).digest("hex");
        if (concurrentSha !== expectedSha) throw err;
      }
    } finally {
      if (fs.existsSync(stagePath)) {
        try {
          fs.unlinkSync(stagePath);
        } catch {
          // Best-effort temp cleanup.
        }
      }
    }
    return { sha256: expectedSha, ref: `cas:sha256:${expectedSha}`, bytes: buf.byteLength, path: finalPath };
  }

  /**
   * @param {unknown} value
   */
  putJson(value) {
    return this.putBytes(Buffer.from(canonicalJsonString(value), "utf8"));
  }

  /**
   * @param {string} refOrSha
   * @returns {Buffer}
   */
  getBytes(refOrSha) {
    const sha256 = normalizeCasSha(refOrSha);
    const p = this.blobPath(sha256);
    if (!fs.existsSync(p)) {
      throw new Error(`CAS object missing: ${sha256}`);
    }
    const buf = fs.readFileSync(p);
    const actualSha = createHash("sha256").update(buf).digest("hex");
    if (actualSha !== sha256) {
      throw new Error(`CAS integrity mismatch for ${sha256}: actual ${actualSha}`);
    }
    return buf;
  }

  /**
   * @param {string} refOrSha
   * @returns {unknown}
   */
  getJson(refOrSha) {
    return JSON.parse(this.getBytes(refOrSha).toString("utf8"));
  }
}
