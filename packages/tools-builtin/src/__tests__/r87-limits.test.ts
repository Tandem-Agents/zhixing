import { expect, it } from "vitest";
import { BoundedStreamCollector } from "../streaming-output.js";
import { collectStream } from "../web-fetch/distill.js";

it("does not account a refused chunk and preserves the accepted bytes across buffer reuse", async () => {
  const written: number[] = [];
  const collector = new BoundedStreamCollector({ maxInlineBytes: 0, spillPort: {
    async writeSpill() { throw new Error("unexpected fallback"); },
    async readPage() { return new Uint8Array(0); },
    async openSpillStream() {
      return {
        async write(chunk) { written.push(chunk[0]!); },
        async finish(meta) { return { ...meta, spillId: "held" }; },
        async abort() {},
      };
    },
  } });
  const bytes = Buffer.alloc(100, 1);
  expect(collector.push(bytes)).toBe(true);
  bytes.fill(2);
  expect(collector.push(bytes)).toBe(false);
  expect(await collector.finalize()).toMatchObject({ totalBytes: 100, exceededHardLimit: true });
  expect(written).toEqual([1]);
});

it("stops the summary producer when it exceeds the requested window", async () => {
  let pulls = 0, closed = false;
  async function* stream() {
    try {
      for (let i = 0; i < 10; i++) {
        pulls++;
        yield { type: "text_delta" as const, text: "z".repeat(1000) };
      }
    } finally {
      closed = true;
    }
  }
  const result = await collectStream(stream(), 1100);
  expect([result.length, pulls, closed]).toEqual([1100, 2, true]);
  expect(result).toContain("truncated");
});
