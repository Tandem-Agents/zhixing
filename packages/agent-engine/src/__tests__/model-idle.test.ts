import { expect, it, vi } from "vitest";
import { createAgentEngine, MemoryJournal, type ModelPort, type ProgressEvent } from "../index.js";

const target = { provider: "test", model: "m", endpoint: "local", authDomain: "test", protocol: "test" };
const spec = { target, input: "task", modelIdleWarnThresholdRatio: 0.25, limits: { modelIdleTimeoutMs: 180 } };
type Warning = Extract<ProgressEvent, { type: "model_idle_warning" }>;

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { release, wait };
}

it.each(["initial", "partial", "empty", "duplicate", "slow", "silent", "cancel", "deadline", "reset", "off"])(
  "uses one idle budget across progress and shutdown (%s)", async mode => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const ready = gate(), paused = gate(), aborted = gate();
    const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
    const warnings: Warning[] = [];
    let stoppedAt: number | undefined;
    try {
      const engine = createAgentEngine({ modelPort: {
        canContinue: () => false,
        async *stream({ abortSignal }) {
          abortSignal.addEventListener("abort", () => {
            stoppedAt = performance.now();
            aborted.release();
          }, { once: true });
          if (mode === "partial") yield { type: "text_delta", text: "started" };
          else if (mode !== "initial") yield { type: "turn_start", frameSeq: 0 };
          ready.release();
          if (mode === "reset" || mode === "off") {
            await sleep(mode === "off" ? 250 : 60);
            yield { type: "text_delta", text: "progress" };
            await sleep(60);
            yield { type: "turn_end", stopReason: "end_turn" };
            return;
          }
          if (mode === "empty" || mode === "duplicate") {
            for (let i = 1; i <= 5; i++) {
              await sleep(30);
              if (mode === "duplicate") yield { type: "turn_start", frameSeq: 0 };
              else yield { type: "text_delta", text: "", frameSeq: i };
            }
          }
          await aborted.wait;
        },
      } });
      const handle = await engine.open("r", {
        ...spec, modelIdleWarnThresholdRatio: mode === "silent" ? undefined : spec.modelIdleWarnThresholdRatio,
        limits: { modelIdleTimeoutMs: mode === "off" ? 0 : 180, ...(mode === "deadline" && { deadlineMs: 70 }) },
      }, "input");
      const observer = (async () => {
        for await (const { event } of engine.observe(handle, 0)) {
          if (event.type !== "model_idle_warning") continue;
          warnings.push(event);
          if (mode === "slow") await paused.wait;
        }
      })();
      await ready.wait;
      await vi.advanceTimersByTimeAsync(44);
      expect(warnings).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      const quiet = mode === "off" || mode === "silent";
      const repeated = mode === "empty" || mode === "duplicate";
      expect(warnings).toHaveLength(quiet ? 0 : 1);
      if (!quiet) expect(warnings[0]).toMatchObject({
        timeoutMs: 180, framesReceived: mode === "initial" ? 0 : repeated ? 2 : 1, idleMs: 45,
      });
      if (mode === "cancel") await engine.submit("r", "stop", { type: "cancel" });
      await vi.advanceTimersByTimeAsync(400);
      const terminal = await handle.waitForTerminal();
      paused.release();
      await observer;
      if (mode === "cancel" || mode === "deadline") {
        expect(terminal.status).toBe(mode === "cancel" ? "cancelled" : "limit_exceeded");
        expect(stoppedAt).toBe(mode === "cancel" ? 45 : 70);
        expect(terminal.error?.details?.kind).not.toBe("model_idle_timeout");
      } else if (mode === "off" || mode === "reset") {
        expect(terminal.status).toBe("completed");
        expect(stoppedAt).toBeUndefined();
        if (mode === "reset") expect(warnings[1]).toMatchObject({ idleMs: 45, framesReceived: 2 });
      } else {
        expect(stoppedAt).toBe(180);
        expect(terminal.error).toMatchObject({ code: "deadline_exceeded", details: {
          kind: "model_idle_timeout", timeoutMs: 180, idleMs: 180,
          framesReceived: mode === "initial" ? 0 : repeated ? 6 : 1,
        } });
      }
      expect(warnings).toHaveLength(quiet ? 0 : mode === "reset" ? 2 : 1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      paused.release();
      aborted.release();
      vi.useRealTimers();
    }
  });

it.each([undefined, 0.25])("uses the taking driver's local warning ratio %s and narrowed limit", async ratio => {
  const journal = new MemoryJournal(), entered = gate();
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream({ abortSignal }) {
      yield { type: "turn_start" };
      entered.release();
      if (!abortSignal.aborted) await new Promise<void>(resolve => abortSignal.addEventListener("abort", () => resolve(), { once: true }));
    },
  };
  const old = createAgentEngine({ modelPort, journal });
  const original = await old.open("r", { ...spec, limits: { modelIdleTimeoutMs: 2000 } }, "i");
  await entered.wait;
  const head = (await journal.snapshot("r"))!;
  expect(head.persistedSpec).not.toHaveProperty("modelIdleWarnThresholdRatio");
  const fresh = createAgentEngine({ modelPort, journal });
  await expect(fresh.resume("r", { modelIdleWarnThresholdRatio: 1 })).rejects.toThrow(RangeError);
  expect((await journal.snapshot("r"))?.writerEpoch).toBe(head.writerEpoch);
  const run = await fresh.resume("r", { modelIdleWarnThresholdRatio: ratio, limits: spec.limits });
  const warnings: Warning[] = [];
  for await (const { event } of fresh.observe(run, 0)) {
    if (event.type === "model_idle_warning") warnings.push(event);
  }
  expect(warnings).toHaveLength(ratio === undefined ? 0 : 1);
  if (ratio) expect(warnings[0]).toMatchObject({ framesReceived: 1, timeoutMs: 180 });
  const terminal = await run.waitForTerminal();
  expect(terminal.error?.details).toMatchObject({ kind: "model_idle_timeout", timeoutMs: 180, framesReceived: 1 });
  expect(await original.waitForTerminal()).toEqual(terminal);
});

it("rejects invalid warning thresholds before opening a run", async () => {
  const journal = new MemoryJournal();
  const engine = createAgentEngine({ journal, modelPort: { canContinue: () => false, async *stream() {} } });
  for (const ratio of [0, -0.1, 1, Number.NaN, Infinity])
    await expect(engine.open("r", { ...spec, modelIdleWarnThresholdRatio: ratio }, "i")).rejects.toThrow(RangeError);
  expect(journal.retainedRunCount).toBe(0);
});
