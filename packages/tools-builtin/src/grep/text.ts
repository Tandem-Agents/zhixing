import type { GrepLineText } from "./types.js";

export type GrepTextEncoding =
  | "utf-8"
  | "utf-8-bom"
  | "utf-16le-bom"
  | "utf-16be-bom";

export function grepEncoding(bytes: Uint8Array): GrepTextEncoding {
  if (startsWithBytes(bytes, [0xef, 0xbb, 0xbf])) return "utf-8-bom";
  if (startsWithBytes(bytes, [0xff, 0xfe])) return "utf-16le-bom";
  if (startsWithBytes(bytes, [0xfe, 0xff])) return "utf-16be-bom";
  return "utf-8";
}

export function toGrepLineText(
  text: string,
  maxLineChars: number,
): GrepLineText {
  if (!Number.isInteger(maxLineChars) || maxLineChars < 0) {
    throw new RangeError("maxLineChars must be a non-negative integer");
  }

  if (text.length <= maxLineChars) return { text, truncated: false };
  const count = countUnicodeScalars(text);
  if (count <= maxLineChars) return { text, truncated: false };
  const prefix = Array.from(text.slice(0, maxLineChars * 2)).slice(0, maxLineChars).join("");
  return { text: prefix, truncated: true, omittedScalars: count - maxLineChars };
}

export function countUnicodeScalars(text: string): number {
  let length = 0;
  for (let i = 0; i < text.length; length++) i += text.codePointAt(i)! > 0xffff ? 2 : 1;
  return length;
}

function startsWithBytes(bytes: Uint8Array, expected: readonly number[]): boolean {
  if (bytes.length < expected.length) return false;
  return expected.every((byte, index) => bytes[index] === byte);
}
