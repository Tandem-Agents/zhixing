import { describe, expect, it, vi } from "vitest";
import { createProviderFromResolved, DEFAULT_QUIRKS } from "@zhixing-ai/providers";
import { createControlCompletionPort } from "@zhixing-ai/orchestrator/runtime";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import type {
  AuthorityCallContext,
  ImmediateRootResourceLease,
  ImmediateRootWorkload,
  ReservationOrigin,
  ResourceLease,
} from "@zhixing-ai/core/contracts";
import {
  governControlProvider,
  governControlTextCall,
  type ControlLlmGovernor,
} from "../governed-control-llm.js";
import type { LLMProvider, LLMRole, StreamEvent } from "@zhixing-ai/core";

interface GovernorEvent {
  readonly op: string;
  readonly detail?: unknown;
}

function createGovernorProbe(input?: {
  readonly failAcquire?: boolean;
}): { governor: ControlLlmGovernor; events: GovernorEvent[] } {
  const events: GovernorEvent[] = [];
  const governor: ControlLlmGovernor = {
    async acquireRoot(
      workload: ImmediateRootWorkload,
      budget: ResourceLease["budget"],
      origin: ReservationOrigin,
      ctx: AuthorityCallContext,
    ) {
      events.push({ op: "acquireRoot", detail: { workload, budget, origin, principal: ctx.principal } });
      if (input?.failAcquire) throw new Error("admission rejected");
      return {
        reservationId: `rsv-${workload.id}`,
        admissionClass: origin.admissionClass,
        workload,
        budget,
      } as unknown as ImmediateRootResourceLease;
    },
    async reserveUsage(_lease, usage) {
      events.push({ op: "reserveUsage", detail: usage });
    },
    async consume(_lease, usage) {
      events.push({ op: "consume", detail: usage });
    },
    async settle() {
      events.push({ op: "settle" });
    },
    async release() {
      events.push({ op: "release" });
    },
    async settleAndRelease() {
      events.push({ op: "settleAndRelease" });
    },
  };
  return { governor, events };
}

const origin = {
  admissionClass: "interactive",
  entry: "conversation-input",
} as const;

describe("governControlTextCall", () => {
  it("the production llm.complete binding selects the current governor for every call", async () => {
    const source = ts.createSourceFile("command.ts",
      await readFile(new URL("../command.ts", import.meta.url), "utf8"),
      ts.ScriptTarget.Latest, true);
    let initializer: ts.Expression | undefined;
    const visit = (node: ts.Node): void => {
      if (ts.isPropertyAssignment(node) && node.name.getText(source) === "llmComplete") {
        initializer = node.initializer;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(initializer).toBeDefined();
    const first = createGovernorProbe();
    const second = createGovernorProbe();
    const authority = { resourceGovernor: first.governor };
    const emitted = ts.transpileModule(
      "const call = " + initializer!.getText(source) + "; call;",
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    const call = runInNewContext(emitted, {
      boundAuthorityRuntime: authority,
      modelRuntimePort: { ensureFreshBeforeAdmission:async () => undefined },
      activeEphemeralSlot: { runtime: { callText: async (prompt: string) => prompt },inFlight:0,retireOnIdle:false },
      governControlTextCall,
    });
    await expect(call("first")).resolves.toBe("first");
    authority.resourceGovernor = second.governor;
    await expect(call("second", "light")).resolves.toBe("second");
    for (const probe of [first, second]) {
      expect(probe.events.map((event) => event.op)).toEqual(["acquireRoot", "settleAndRelease"]);
    }
  });

  it("admits, meters and settles one governed control call in order", async () => {
    const probe = createGovernorProbe();
    const governed = governControlTextCall(
      { governor: probe.governor, origin, workPrefix: "llm-complete" },
      async (prompt, _role, opts) => {
        const metering = opts?.modelCallMetering;
        expect(metering).toBeDefined();
        const reservation = await metering!.meter.reserve({
          callIndex: metering!.nextCallIndex!(),
          tokenUpperBound: 1_000,
        });
        await metering!.meter.consume({ usageId: reservation.usageId, tokens: 42 });
        return `governed:${prompt}`;
      },
    );
    await expect(governed("hello", "light")).resolves.toBe("governed:hello");
    expect(probe.events.map((event) => event.op)).toEqual([
      "acquireRoot",
      "reserveUsage",
      "consume",
      "settleAndRelease",
    ]);
    const reserve = probe.events[1]!.detail as { usageId: string; tokens: number; calls: number };
    const consume = probe.events[2]!.detail as { usageId: string; tokens: number; calls: number };
    expect(reserve.usageId).toBe(consume.usageId);
    expect(reserve.tokens).toBe(1_000);
    expect(consume.tokens).toBe(42);
  });

  it("conservatively consumes unresolved reservations when the call fails", async () => {
    const probe = createGovernorProbe();
    const governed = governControlTextCall(
      { governor: probe.governor, origin, workPrefix: "turn-maintenance" },
      async (_prompt, _role, opts) => {
        const metering = opts!.modelCallMetering!;
        await metering.meter.reserve({
          callIndex: metering.nextCallIndex!(),
          tokenUpperBound: 777,
        });
        throw new Error("provider interrupted");
      },
    );
    await expect(governed("condense")).rejects.toThrow("provider interrupted");
    const ops = probe.events.map((event) => event.op);
    expect(ops).toEqual(["acquireRoot", "reserveUsage", "consume", "settleAndRelease"]);
    const conservative = probe.events[2]!.detail as { tokens: number };
    expect(conservative.tokens).toBe(777);
  });

  it("governs every provider chat call as one control work with streaming metering", async () => {
    const probe = createGovernorProbe();
    const rawProvider: LLMProvider = {
      id: "test-provider",
      models: [],
      async *chat(): AsyncGenerator<StreamEvent, void, undefined> {
        yield { type: "text", text: "partial" } as unknown as StreamEvent;
        yield {
          type: "message_end",
          usage: { inputTokens: 10, outputTokens: 5 },
        } as unknown as StreamEvent;
      },
    };
    const governed = governControlProvider(
      {
        governor: probe.governor,
        origin: { admissionClass: "advancement", entry: "advancement-control" },
        workPrefix: "advancement",
        defaultMaxOutputTokens: 1_000,
      },
      rawProvider,
    );
    const events: string[] = [];
    for await (const event of governed.chat({
      model: "m",
      messages: [],
      maxTokens: 100,
    } as never)) {
      events.push((event as { type: string }).type);
    }
    expect(events).toEqual(["text", "message_end"]);
    expect(probe.events.map((event) => event.op)).toEqual([
      "acquireRoot",
      "reserveUsage",
      "consume",
      "settleAndRelease",
    ]);
    const consume = probe.events[2]!.detail as { tokens: number };
    expect(consume.tokens).toBe(15);
  });

  it("finalizes the provider control work when the stream is abandoned early", async () => {
    const probe = createGovernorProbe();
    const rawProvider: LLMProvider = {
      id: "test-provider",
      models: [],
      async *chat(): AsyncGenerator<StreamEvent, void, undefined> {
        yield { type: "text", text: "first" } as unknown as StreamEvent;
        yield { type: "text", text: "second" } as unknown as StreamEvent;
      },
    };
    const governed = governControlProvider(
      {
        governor: probe.governor,
        origin: { admissionClass: "advancement", entry: "advancement-control" },
        workPrefix: "advancement",
        defaultMaxOutputTokens: 500,
      },
      rawProvider,
    );
    const stream = governed.chat({ model: "m", messages: [] } as never);
    await stream.next();
    await stream.return?.(undefined as never);
    const ops = probe.events.map((event) => event.op);
    expect(ops).toEqual(["acquireRoot", "reserveUsage", "consume", "settleAndRelease"]);
    const conservative = probe.events[2]!.detail as { tokens: number };
    expect(conservative.tokens).toBeGreaterThan(0);
  });

  it.each(["acquireRoot", "reserveUsage", "consume", "settleAndRelease"] as const)(
    "ends an aborted control stream while %s is pending and drains one charge", async cut => {
      const { events, governor } = createGovernorProbe();
      let release!: () => void, signal!: () => void;
      const wait = new Promise<void>(resolve => { release = resolve; });
      const reached = new Promise<void>(resolve => { signal = resolve; });
      const hold = async <R,>(result: R) => { signal(); await wait; return result; };
      const controller = new AbortController();
      const controlled = governControlProvider({
        origin, workPrefix: "bounded", defaultMaxOutputTokens: 100,
        governor: {
          ...governor,
          acquireRoot: async (...args) => {
            const lease = await governor.acquireRoot(...args);
            return cut === "acquireRoot" ? hold(lease) : lease;
          },
          reserveUsage: async (...args) => {
            await governor.reserveUsage(...args);
            if (cut === "reserveUsage") await hold(undefined);
          },
          consume: async (...args) => {
            await governor.consume(...args);
            if (cut === "consume") await hold(undefined);
          },
          settleAndRelease: async (...args) => {
            await governor.settleAndRelease(...args);
            if (cut === "settleAndRelease") await hold(undefined);
          },
        },
      }, { id: "fixture", models: [], async *chat() {
        events.push({ op: "model" });
        yield { type: "message_end", stopReason: "end_turn", usage: { inputTokens: 500, outputTokens: 3 } };
      } });
      const done = (async () => {
        for await (const _frame of controlled.chat({ model: "m", messages: [], abortSignal: controller.signal })) { /* drain */ }
      })();
      try {
        await Promise.race([reached, done.then(() => { throw Error("missed receipt"); })]);
        controller.abort();
        await expect(done).rejects.toBe(controller.signal.reason);
        release();
        await new Promise(resolve => setImmediate(resolve));
        const sent = cut === "consume" || cut === "settleAndRelease";
        expect(events.map(e => e.op)).toEqual(cut === "acquireRoot" ? ["acquireRoot", "settleAndRelease"]
          : ["acquireRoot", "reserveUsage", ...sent ? ["model"] : [], "consume", "settleAndRelease"]);
        const charge = events.find(e => e.op === "consume");
        if (charge) expect((charge.detail as { tokens?: number }).tokens ?? 0).toBe(sent ? 503 : 0);
      } finally { release(); }
    });

  it("performs no metering side-effects when admission itself is rejected", async () => {
    const probe = createGovernorProbe({ failAcquire: true });
    const governed = governControlTextCall(
      { governor: probe.governor, origin, workPrefix: "llm-complete" },
      async () => "unreachable",
    );
    await expect(governed("hello")).rejects.toThrow("admission rejected");
    expect(probe.events.map((event) => event.op)).toEqual(["acquireRoot"]);
  });
});

it.each(["valid", "progress replay", "usage decline", "disputed replay", "negative cache", "excess reasoning", "text conflict", "part conflict", "high total", "only total", "refusal"])(
  "uses the real Responses body and bill independently at control completion (%s)", async mode => {
    const { governor, events } = createGovernorProbe();
    const deadlineAt = new Date(Date.now() + 30_000).toISOString();
    const lease = await governor.acquireRoot({ kind: "control", id: "case", attempt: 1 }, { maxCalls: 1 }, origin, {
      requestId: "case", deadlineAt, principal: { kind: "host", component: "control-llm" },
    });
    const item = { type: "message", id: "m", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "use" }] };
    const pos = { output_index: 0, item_id: item.id, content_index: 0 };
    const disagreement = mode === "usage decline" || mode === "disputed replay";
    const start = { type: "response.created", sequence_number: 0, response: {
      id: "r", usage: { input_tokens: 3, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 } },
    } };
    const frames = [
      ...(disagreement || mode === "progress replay" ? [start, { type: "response.in_progress", response: {
        id: "r", usage: { input_tokens: 3, output_tokens: 1, output_tokens_details: { reasoning_tokens: 1 } },
      } }] : [{ type: "response.created", response: { id: "r" } }]),
      ...(disagreement ? [{ ...start, sequence_number: mode === "usage decline" ? 2 : 0 }] : []),
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
      { type: "response.output_text.delta", ...pos, delta: "use" },
      { type: "response.output_text.done", ...pos, text: mode === "text conflict" ? "stop" : "use" },
      { type: "response.content_part.done", ...pos, part: { type: "output_text", text: mode === "part conflict" ? "stop" : "use" } },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "r", status: "completed", output: [item],
        usage: mode === "only total" ? { total_tokens: 9000 } : {
          input_tokens: 3, output_tokens: 1, total_tokens: mode === "high total" ? 9000 : 4,
          input_tokens_details: { cached_tokens: mode === "negative cache" ? -1 : 1 },
          output_tokens_details: { reasoning_tokens: mode === "excess reasoning" ? 4 : disagreement ? 0 : 1 } } } },
      ...(mode === "progress replay" ? [start] : []),
    ];
    const wire = mode === "refusal" ? [{ type: "response.completed", response: {
      id: "r", status: "completed", usage: { total_tokens: 9000 },
      output: [{ ...item, content: [{ type: "refusal", refusal: '{"decision":"safe"}' }] }],
    } }] : frames;
    const fetch = vi.fn(async () => new Response(wire.map((f, sequence_number) =>
      "event: " + f.type + "\ndata: " + JSON.stringify({ sequence_number, ...f }) + "\n\n").join(""),
    { headers: { "content-type": "text/event-stream" } }));
    vi.stubGlobal("fetch", fetch);
    const provider = createProviderFromResolved({ id: "fixture", connectionId: "fixture", name: "fixture", sourceOriginKey: "test",
      protocol: "openai-responses", baseUrl: "https://fixture.invalid", authMode: "none", apiKey: "", declaredModels: [],
      quirks: { ...DEFAULT_QUIRKS } });
    try {
      const role: LLMRole = { model: "m", provider, chat: request => provider.chat({ ...request, model: "m" }) };
      const port = createControlCompletionPort({ roles: { main: role, light: role }, meter: governor, defaultMaxOutputTokens: 128 });
      const answer = await port.complete({ role: "main", messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
        lease, abort: new AbortController().signal, deadlineAt });
      expect(fetch).toHaveBeenCalledOnce();
      expect(answer.ok).toBe(mode !== "refusal" && !mode.endsWith("conflict"));
      if (answer.ok) expect(answer.text).toBe("use");
      const over = mode.endsWith("total") || mode === "refusal";
      const known = mode === "valid" || mode === "progress replay";
      expect(events.map(e => e.op)).toEqual(known || over ? ["acquireRoot", "reserveUsage", "consume"] : ["acquireRoot", "reserveUsage"]);
      const reservation = events[1]!.detail as { tokens: number; usageId: string };
      expect(reservation.tokens).toBeGreaterThan(4);
      if (known) expect(events[2]?.detail).toMatchObject({ tokens: 4, usageId: reservation.usageId });
      if (over) expect(events[2]?.detail).toMatchObject({ tokens: 9000, usageId: reservation.usageId,
        modelUsage: { unattributedTokens: mode === "high total" ? 8996 : 9000 } });
    } finally {
      vi.unstubAllGlobals();
      await provider.close?.();
    }
  });
