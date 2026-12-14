import { runContextStorage } from "@zhixing-ai/orchestrator/runtime";
import { createAdvancementProposalTool } from "../advancement-proposal-tool.js";
import { join } from "node:path";
import { it, expect } from "vitest";
import {
  emptyNormalizedUsage,
  FileTransactionalJournal,
  type ModelPort,
  type ModelStreamFrame,
  type ToolActivity,
} from "@zhixing-ai/agent-engine/durable";
import { makeRuntimeFixture } from "./engine-issuance.js";
import { createBuiltinToolPort } from "@zhixing-ai/tools-builtin";
import type { ToolDefinition } from "@zhixing-ai/core/types";
import { createTempDir } from "@zhixing-ai/test-utils";
import { executionTurnContext } from "../execution-turn-context.js";
import type { RunTurnOptions } from "@zhixing-ai/owner-kernel/types";

it.each([false,true])("keeps successful task stops and drops failed calls across the approval boundary: %s", async restart => {
  const home = await createTempDir("control-replay");
  const actions = ["a","failed","b"];
  const executed: string[] = [];
  const tools: ToolDefinition[] = actions.map(name => ({
    name,description:name,inputSchema:{type:"object",properties:{},additionalProperties:false},
    isReadOnly:false,effectClass:"stateful_local",conflictDomain:"task",needsPermission:false,
    requiresExplicitConfirmation:name==="b" && restart,
    async call() {
      executed.push(name);
      await runContextStorage.getStore()!.bus.emit("post_turn_control:requested",
        {kind:"stop_task",conversationId:"session",runId:name});
      return {content:name,isError:name==="failed"};
    },
  }));
  const answers = new Map<string,{approved:true}>();
  let resumeTicket: string | undefined;
  let requests = 0;
  const modelPort:ModelPort = {canContinue:()=>false, async *stream(): AsyncGenerator<ModelStreamFrame>{
    const name=actions[requests++];
    if (name) {
      const id={sourceIndex:0,providerCallId:"call-"+name};
      yield {type:"tool_call_start",...id,name};
      yield {type:"tool_call_delta",...id,argsFragment:"{}"};
      yield {type:"tool_call_end",...id};
    } else yield {type:"text_delta",text:"done"};
    yield {type:"turn_end",stopReason:name?"tool_use":"end_turn",usage};
  }};
  const run = async (mode:"open"|"resume"|"deliver") => {
    const journal = new FileTransactionalJournal({rootDir:join(home,"journal")});
    const fixture = makeRuntimeFixture(home,{tools,ports:{
      journal,model:()=>modelPort, tools:list=>createBuiltinToolPort(list,{
        workingDirectory:home,fenceVerifier:journal.createFenceVerifier(),
      }),
    }});
    const host = await fixture.create("session",broker => {
      broker.requestConfirmation = async request => {
        if (request.tool === "b" && restart && mode === "open") {
          resumeTicket = request.id;
          throw Error("switch at approval");
        }
        answers.set(request.id,{approved:true});
        return {kind:"allow-once"};
      };
    });
    try {
      const stream=host.run([{role:"user",content:[{type:"text",text:"stop"}]}],{
        source:"interactive",runId:"owner",assignmentId:"assignment",assignmentIssuedAt:"2026-10-01T00:00:00.000Z",
        authorizeToolExecution:async()=>[],
        modelCallResourceMeter:{reserve:async()=>({usageId:"meter"}),consume:async()=>{}},
        engineRun:{mode,binding:{v:1,runId:"control",authorityId:host.engineAuthority!.id,
          inputDigest:"control-input",deviceDigest:"device",providerIds:[]},
          readApproval:async id=>mode==="resume" && resumeTicket === id ? {approved:true}:answers.get(id)},
      });
      for(;;){const next=await stream.next(); if(next.done)return next.value;}
    } finally {await host.dispose();}
  };
  if (restart) await expect(run("open")).rejects.toThrow("switch at approval");
  const result = await run(restart?"resume":"open");
  for(const output of [result,await run("deliver")]) {
    expect(output.agentResult.reason).toBe("completed");
    expect(output.runRecord.postTurnControl?.stops?.map(stop=>stop.runId)).toEqual(["a","b"]);
  }
  expect(executed).toEqual(actions);
  expect(requests).toBe(4);
},15000);

const P = "propose_advancement";
const B = "barrier";
const usage = { ...emptyNormalizedUsage(), totalInputTokens: 2, uncachedInputTokens: 2, outputTokens: 1 };

it.each(["none", "started"] as const)("keeps %s across an actual approval handoff", async (prior) => {
  const home = await createTempDir("proposal-window");
  const observed: Array<ToolActivity | undefined> = [];
  const starts: string[] = [];
  let ticket: string | undefined;
  const calls: string[][] = [["read"], [B], ["read", P, "write"], []];
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream(request): AsyncGenerator<ModelStreamFrame> {
      const names = calls[observed.length]!;
      observed.push(request.priorToolActivity);
      yield { type: "turn_start" };
      let i = 0;
      for (const name of names) {
        const id = { sourceIndex: i, providerCallId: String(i++) };
        yield { type: "tool_call_start", name, ...id };
        yield {
          type: "tool_call_delta",
          argsFragment: observed.length === 1 && prior === "none" ? '{"invalid":true}' : "{}",
          ...id,
        };
        yield { type: "tool_call_end", ...id };
      }
      if (observed.length === 3 && prior === "none") expect(starts).toEqual([]);
      if (names.length === 0) yield { type: "text_delta", text: "all done" };
      yield { type: "turn_end", stopReason: names.length ? "tool_use" : "end_turn", usage };
    },
  };
  const tools = ["read", "write", B].map(
    (name): ToolDefinition => ({
      name,
      description: name,
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      effectClass: name === "read" ? "pure_read" : "stateful_local",
      resolveResourceKeys: () => ["test:" + name],
      isReadOnly: name === "read",
      conflictDomain: name,
      needsPermission: false,
      requiresExplicitConfirmation: name === B,
      async call() {
        starts.push(name);
        return { isError: false, content: name };
      },
    }),
  );
  const proposal = createAdvancementProposalTool();
  tools.push({
    ...proposal,
    call: (input, ctx) => {
      starts.push(P);
      return proposal.call(input, ctx);
    },
  });
  const runId = "engine-control";
  const options: RunTurnOptions = {
    source: "interactive",
    runId: "owner",
    assignmentId: "assignment-a",
    assignmentIssuedAt: new Date().toISOString(),
    turnContext: executionTurnContext({
      controlContext: [],
      ingress: {
        kind: "first-party",
        ingressId: "input-a",
        surfacePrincipal: "owner",
        deviceId: "local",
        receivedAt: new Date().toISOString(),
        turnOrigin: {
          channel: "rpc",
          triggeredBy: "owner",
          enabledControls: [P],
        },
      },
    }),
    authorizeToolExecution: async () => [],
    modelCallResourceMeter: { reserve: async () => ({ usageId: "guard" }), consume: async () => {} },
  };
  const session = async (restart: boolean) => {
    const journal = new FileTransactionalJournal({ rootDir: join(home, "journal") });
    const fixture = makeRuntimeFixture(home, {
      tools,
      ports: {
        journal,
        model: () => modelPort,
        tools: (list) =>
          createBuiltinToolPort(list, {
            workingDirectory: home,
            fenceVerifier: journal.createFenceVerifier(),
          }),
      },
    });
    return fixture.create("session", (broker) => {
      if (!restart)
        broker.requestConfirmation = async (request) => {
          ticket = request.id;
          throw Error("approval boundary");
        };
    });
  };
  const first = await session(false);
  const binding = {
    v: 1 as const,
    runId,
    authorityId: first.engineAuthority!.id,
    inputDigest: "input-a",
    deviceDigest: "device-a",
    providerIds: [],
  };
  async function execute(mode: "open" | "resume") {
    const host = mode === "open" ? first : await session(true);
    const stream = host.run([{ role: "user", content: [{ type: "text", text: "work" }] }], {
      ...options,
      engineRun: {
        binding,
        mode,
        readApproval: async (id) => {
          if (mode === "resume") {
            expect(id).toBe(ticket);
            return { approved: false };
          }
          return undefined;
        },
      },
    });
    for (;;) {
      const item = await stream.next();
      if (item.done) return item.value;
    }
  }
  await expect(execute("open")).rejects.toThrow("approval boundary");
  const result = await execute("resume");
  expect(result.agentResult.reason).toBe("completed");
  expect(observed[2]).toBe(prior);
  if (prior === "none") {
    expect(starts).toEqual([P]);
    expect(observed).toHaveLength(3);
    expect(result.runRecord.postTurnControl?.intent.kind).toBe(P);
  } else {
    expect(starts).not.toContain(P);
    expect(starts).not.toContain("write");
    expect(starts[0]).toBe("read");
    expect(observed).toHaveLength(4);
    expect(result.runRecord.postTurnControl).toBeUndefined();
  }
});

it.each([
  ["absent read-first", false, ["R", P, "W"], "ok"],
  ["absent write-first", false, ["W", P, "R"], "ok"],
  ["absent with stale enablement", true, ["W", P, "R"], "ok"],
  ["read-first", false, ["R", P, "W"], "ok"],
  ["write-first", false, ["W", P, "R"], "ok"],
  ["eligible", true, ["R", P, "W"], "ok"],
  ["bad arguments", true, ["W", P, "R"], "bad"],
  ["failed", true, [P, "W", "R"], "failed"],
  ["thrown", true, ["W", P, "R"], "throw"],
  ["duplicate", true, [P, "W", P, "R"], "ok"],
] as const)("applies trusted proposal eligibility at the production port: %s", async (source, enabled, order, ending) => {
  const home = await createTempDir("proposal-wires");
  const started: string[] = [];
  const installed = !source.startsWith("absent");
  const canPropose = enabled && installed;
  const readFirst = source.endsWith("read-first");
  const firstRead = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const declarations = Promise.withResolvers<void>();
  const runs: string[][] = [];
  const proposal = createAdvancementProposalTool();
  const tools: ToolDefinition[] = [
    ...["R", "W"].map(
      (name): ToolDefinition => ({
        name,
        description: name,
        inputSchema: { type: "object" },
        effectClass: name === "R" ? "pure_read" : "stateful_local",
        isReadOnly: name === "R",
        conflictDomain: name,
        resolveResourceKeys: () => ["domain:" + name + ":one"],
        needsPermission: false,
        boundaries: [
          { boundaryType: "app-state", access: name === "R" ? "read" : "write", dynamic: false },
        ],
        async call() {
          started.push(name);
          if (name === "R") firstRead.resolve();
          return { content: name };
        },
      }),
    ),
    {
      ...proposal,
      async call(args, ctx) {
        started.push(P);
        if (ending === "throw") throw Error("controlled failure");
        if (ending === "failed") return { content: "not accepted", isError: true };
        return proposal.call(args, ctx);
      },
    },
  ];
  const port: ModelPort = {
    canContinue: () => false,
    async *stream(req): AsyncGenerator<ModelStreamFrame> {
      const index = runs.length;
      const names = index === 0 ? [...order] : index === 1 && ending === "bad" ? [P] : [];
      runs.push(names);
      yield { type: "turn_start" };
      for (const [sourceIndex, name] of names.entries()) {
        const id = { sourceIndex, providerCallId: "call-" + index + "-" + sourceIndex };
        yield { type: "tool_call_start", ...id, name };
        yield {
          type: "tool_call_delta",
          ...id,
          argsFragment: name === P && index === 0 && ending === "bad" ? '{"unexpected":1}' : "{}",
        };
        yield { type: "tool_call_end", ...id };
        if (readFirst && index === 0 && sourceIndex === 0) await firstRead.promise;
      }
      if (index === 0) {
        declarations.resolve();
        await gate.promise;
      }
      if (index > 1) throw Error("Unexpected extra request " + req.attemptId);
      if (!names.length) yield { type: "text_delta", text: "done" };
      yield { type: "turn_end", usage, stopReason: names.length ? "tool_use" : "end_turn" };
    },
  };
  const fixture = makeRuntimeFixture(home, {
    tools: installed ? tools : tools.filter(tool => tool.name !== P),
    ports: {
      model: () => port,
      tools: (list) => createBuiltinToolPort(list, { workingDirectory: home }),
    },
  });
  const runtime = await fixture.create("one");
  const inputs = executionTurnContext({
    controlContext: [],
    ingress: {
      kind: "first-party",
      ingressId: "first",
      surfacePrincipal: "owner",
      deviceId: "local",
      receivedAt: new Date().toISOString(),
      turnOrigin: { channel: "rpc", triggeredBy: "owner", enabledControls: enabled ? [P] : [] },
    },
  });
  const drive = (async () => {
    const output = runtime.run([{ role: "user", content: [{ type: "text", text: "work" }] }], {
      turnContext: inputs,
    });
    for (;;) {
      const event = await output.next();
      if (event.done) return event.value;
    }
  })();
  try {
    const atGate = await Promise.race([
      declarations.promise.then(() => true),
      drive.then(() => false),
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2500).unref()),
    ]);
    if (!atGate) {
      firstRead.resolve();
      gate.resolve();
      const result = await drive;
      throw Error(
        "Read did not start before later frames: " +
          JSON.stringify({ runs, started, output: result.newMessages }),
      );
    }
    expect(started).toEqual(readFirst ? ["R"] : []);
    gate.resolve();
    const result = await drive;
    const failed = ending === "throw" || ending === "failed";
    expect(started).not.toContain("W");
    expect(started.filter((x) => x === P)).toHaveLength(canPropose && source !== "duplicate" ? 1 : 0);
    expect(runs).toHaveLength(!canPropose || ending === "bad" || source === "duplicate" ? 2 : 1);
    expect(result.agentResult.reason).toBe(failed ? "error" : "completed");
    expect(result.pendingPostTurnControl?.intent.kind).toBe(
      canPropose && !failed && source !== "duplicate" ? P : undefined,
    );
    const pairIds = result.newMessages.flatMap((m) =>
      m.content.flatMap((b) => (b.type === "tool_result" ? [b.toolUseId] : [])),
    );
    expect(pairIds).toEqual(runs.flatMap((names, index) => names.map((_, i) => "call-" + index + "-" + i)));
  } finally {
    gate.resolve();
    firstRead.resolve();
    await runtime.dispose();
  }
});
