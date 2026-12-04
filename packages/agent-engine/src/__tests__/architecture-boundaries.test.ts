import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { MemoryJournal } from "../memory-journal.js";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..", "..");
const SRC_ROOT = path.join(PACKAGE_ROOT, "src");

async function listProductionTsFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name === "__tests__") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await listProductionTsFiles(full)));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
      files.push(full);
    }
  }
  return files;
}

describe("@zhixing-ai/agent-engine architectural boundaries", () => {
  it("declares zero runtime dependencies and exact canonical exports", async () => {
    const manifest = JSON.parse(
      await fs.readFile(path.join(PACKAGE_ROOT, "package.json"), "utf8"),
    ) as {
      readonly name: string;
      readonly dependencies?: Record<string, string>;
      readonly exports?: Record<string, { readonly types?: string; readonly import?: string }>;
    };

    expect(manifest.name).toBe("@zhixing-ai/agent-engine");
    expect(Object.keys(manifest.dependencies ?? {})).toEqual([]);
    expect(manifest.exports?.["."]).toEqual({
      types: "./dist/index.d.ts",
      import: "./dist/index.js",
    });
    expect(manifest.exports?.["./contracts"]).toEqual({
      types: "./dist/contracts.d.ts",
      import: "./dist/contracts.js",
    });
    expect(manifest.exports?.["./strategies"]).toEqual({
      types: "./dist/strategies.d.ts",
      import: "./dist/strategies.js",
    });
  });

  it("has zero AsyncLocalStorage, zero reverse workspace imports, and zero business-layer terms", async () => {
    const files = await listProductionTsFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThanOrEqual(8);

    const forbiddenBusinessTerms = [
      "workscene",
      "ownerKernel",
      "OwnerKernel",
      "SkillCatalog",
      "ConversationManager",
      "ChannelAdapter",
    ];

    for (const file of files) {
      const source = await fs.readFile(file, "utf8");
      const rel = path.relative(PACKAGE_ROOT, file);

      expect(source, `${rel} must not use AsyncLocalStorage`).not.toMatch(/\bAsyncLocalStorage\b/u);
      expect(source, `${rel} must not import any @zhixing-ai/* package`).not.toMatch(
        /(?:from|import\s*\()\s*["']@zhixing-ai\//u,
      );
      for (const term of forbiddenBusinessTerms) {
        expect(source, `${rel} must not contain business term ${term}`).not.toContain(term);
      }
    }
  });

  it("keeps MemoryJournal, journal-state-reducer, and budget-lineage strictly free of node:fs imports, and keeps engine.ts modular", async () => {
    const journal = new MemoryJournal();
    expect(journal.isDurable).toBe(false);

    for (const pureModule of [
      "memory-journal.ts",
      "journal-state-reducer.ts",
      "budget-lineage.ts",
    ]) {
      const source = await fs.readFile(path.join(SRC_ROOT, pureModule), "utf8");
      expect(source, `${pureModule} must have zero node:fs imports`).not.toMatch(
        /(?:from|import\s*\()\s*["']node:fs/u,
      );
    }

    const engineSrc = await fs.readFile(path.join(SRC_ROOT, "engine.ts"), "utf8");
    expect(engineSrc.split(/\r?\n/u).length).toBeLessThan(2_500);
  });

  it("R18: exposes explicit public scheduler/writer-liveness root boundary and retires internal ScheduledSlotState", async () => {
    const rootExports = await import("../index.js");
    expect("WriterLivenessTracker" in rootExports).toBe(true);
    expect("CausalToolScheduler" in rootExports).toBe(true);
    expect("pickModelOrigin" in rootExports).toBe(true);
    expect("sliceFromLatestAdoptedCompaction" in rootExports).toBe(true);
    expect("ScheduledSlotState" in rootExports).toBe(false);

    const indexSrc = await fs.readFile(path.join(SRC_ROOT, "index.ts"), "utf8");
    expect(indexSrc).not.toContain("ScheduledSlotState");

    const tracker = new rootExports.WriterLivenessTracker();
    const guard: import("../index.js").RunWriterLivenessGuard = tracker.forRun("pub-boundary-run");
    const toolSpec: import("../contracts.js").EngineToolSpec = {
      name: "pub_read",
      schema: { type: "object", properties: {} },
      effectClass: "pure_read",
      execute: async () => "pub-ok",
    };
    const ctx: import("../index.js").CausalSchedulerContext = {
      admitStart: (_request, begin) => begin(),
      runId: "pub-boundary-run",
      attemptId: "att-1",
      writerEpoch: 1,
      isDurableJournal: false,
      catalogByName: new Map([["pub_read", toolSpec]]),
      policyGate: new rootExports.DefaultPolicyGate({ allowedTools: ["pub_read"] }),
      lockCoordinator: new rootExports.ResourceLockCoordinator(),
      slotLimiter: new rootExports.ExecutionSlotLimiter(2),
      abortSignal: new AbortController().signal,
      nextSeq: () => 1,
      writerLiveness: guard,
    };
    const scheduler = new rootExports.CausalToolScheduler(ctx);
    scheduler.onToolCallStart(0, "c1", "pub_read");
    scheduler.onToolCallDelta(0, "c1", "{}");
    await scheduler.onToolCallEnd(0, "c1");
    const outcome: import("../index.js").StepScheduleOutcome = await scheduler.finalizeStep(true);
    expect(outcome.settlements).toHaveLength(1);
    expect(outcome.settlements[0]?.status).toBe("ok");
  });
});
