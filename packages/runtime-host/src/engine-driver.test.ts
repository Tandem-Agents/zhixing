import { createHash } from "node:crypto";
import { createTempDir } from "@zhixing-ai/test-utils";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  createAgentEngine, DefaultPolicyGate, emptyNormalizedUsage, FileArtifactSpillStore,
  FileTransactionalJournal, type ModelPort, type ModelStreamFrame, type EngineToolSpec,
} from "@zhixing-ai/agent-engine/durable";
import type { Message, RunInputPort } from "@zhixing-ai/core/types";
import { bindInput } from "./engine-input.js";
import { digest, settlementBlock } from "./engine-transcript.js";
import { executionAuthority } from "./engine-driver.js";
import { bindTools } from "./host-tools.js";

const target = { provider: "test", endpoint:"local", model:"m", authDomain:"t", protocol:"openai-responses" } as const;
const usage = { ...emptyNormalizedUsage(), totalInputTokens: 3, uncachedInputTokens: 3, outputTokens: 2 };
const id = { sourceIndex: 0, providerCallId: "tool-1" };
const base = { name: "one", version: "1", schema: { type: "object" }, effectClass: "external", conflictDomain: "test" } as const;

async function fixture() {
  const home = await createTempDir("bound-run");
  const fresh = () => new FileTransactionalJournal({ rootDir: join(home, "runs") });
  const journal = fresh();
  const binding = { v: 1 as const, runId: "r", inputDigest: "i", authorityId: digest(journal.authorityId),
    deviceDigest: "device", providerIds: [] };
  const requests: string[][] = [];
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream(request): AsyncGenerator<ModelStreamFrame> {
      requests.push(JSON.stringify(request.messages).match(/msg-[XY]/g) ?? []);
      if (requests.length === 1) {
        yield { type: "tool_call_start", ...id, name: base.name };
        yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
        yield { type: "tool_call_end", ...id };
        yield { type: "turn_end", stopReason: "tool_use", usage };
      } else {
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn", usage };
      }
    },
  };
  return { home, fresh, journal, binding, requests, modelPort };
}

it.each(["cancel", "denied-in-executor", "denied-in-engine", "late-denial", "late-approval"] as const)(
  "reclaims a parked approval through its owner once: %s", async mode => {
    const { fresh, journal, modelPort, binding, requests } = await fixture();
    const execute = vi.fn(async () => "forbidden");
    const tools = [{ ...base, execute }];
    const governance = { policyGate: new DefaultPolicyGate({allowedTools: ["one"], approvalRequiredTools: ["one"]}) };
    const freshEngine = () => createAgentEngine({journal: fresh(), modelPort, autoResumeParked:false});
    const first = freshEngine();
    const opening = await first.open("r",{target,input:"go",tools,governance},"i");
    void opening.waitForTerminal().catch(() => undefined);
    await vi.waitFor(async () => {
      expect((await journal.snapshot("r"))?.parked).toBe(true);
      expect(first.getActiveDriverCount?.()).toBe(0);
    }, { timeout: 5000 });
    const authority = executionAuthority(fresh());
    if (mode === "cancel") {
      expect(await authority.cancelAndCheck!({ ...binding, inputDigest: "other" })).toBe(false);
      expect((await journal.snapshot("r"))?.cancelAccepted).toBe(false);
      expect(await authority.cancelAndCheck!(binding)).toBe(true);
      expect(await executionAuthority(fresh()).cancelAndCheck!(binding)).toBe(true);
      expect((await journal.snapshot("r"))?.terminal?.status).toBe("cancelled");
      expect(requests).toHaveLength(1);
    } else {
      const record = (await journal.snapshot("r"))!.pendingApprovals![0]!;
      const { requestId } = record.ticket;
      const denial = { approved:false, reason:"denied by owner" };
      if (mode === "denied-in-engine") {
        await first.submit("r","decision:" + requestId,{ type:"approval_decision", requestId, ...denial });
        expect(Object.keys((await journal.snapshot("r"))!.bufferedNotifications ?? {})).toHaveLength(1);
      }
      const readApproval = vi.fn(async () => mode === "late-approval" ? {approved:true} : denial);
      const { approve } = bindTools({
        tools: [], toolContext:{workingDirectory:"."}, envelope:{ control:{ engineRun:{readApproval} }, correctness:{} },
      } as never, () => [], "r", {} as never, journal);
      const next = freshEngine();
      const submit = vi.spyOn(next, "submit");
      const late = mode === "late-denial" || mode === "late-approval";
      const clock = late ? vi.spyOn(Date, "now").mockReturnValue(record.ticket.deadlineMs + 1) : undefined;
      try {
        await approve(next, "r", record.ticket, record);
      } finally {
        clock?.mockRestore();
      }
      if (mode === "denied-in-engine") {
        expect(readApproval).not.toHaveBeenCalled();
        expect(submit).not.toHaveBeenCalled();
      } else {
        expect(submit).toHaveBeenCalledExactlyOnceWith("r", "decision:" + requestId,
          { type: "approval_decision", requestId, approved:false,
            reason:mode === "late-approval" ? "expired" : denial.reason });
      }
      const terminal = await (await next.resume("r", {tools,governance})).waitForTerminal();
      expect(terminal.settlements.map(item => item.status)).toEqual(["denied"]);
      expect(terminal.settlements[0]?.content).toEqual([{type:"text",
        text:mode === "late-approval" ? "expired" : denial.reason}]);
    }
    expect(execute).not.toHaveBeenCalled();
  }, 15000);

it.each(["direct", "X", "XY"])("preserves one identity through pending input and takeover: %s", async mode => {
  const { fresh, journal, requests, modelPort } = await fixture();
  const offered: Message[] = [];
  const ack = new Set<string>();
  const add = (id: string) => offered.push({ role:"user", content:[{ type:"text", text:"msg-"+id }],
    inputIdentity:{ id, source:{kind:"conversation",conversationId:"synthetic"} } });
  const input: RunInputPort = {
    async receive({seen}) {
      for (const id of seen ?? []) ack.add(id);
      return offered.filter(message => !ack.has(message.inputIdentity!.id));
    },
    async close() {},
  };
  const tools: EngineToolSpec[] = [{ ...base, effectClass:"pure_read", async execute(){ add("X"); return "done"; } }];
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let cut = false;
  async function run(open: boolean) {
    const port = bindInput(input,"r",modelPort,undefined,() => engine,() => journal.snapshot("r"),10,
      async () => { if (!cut) { cut = true; await gate; } });
    const engine = createAgentEngine({journal:fresh(), modelPort: port.modelPort});
    const args = {tools, contextTransform: port.contextTransform};
    return open ? engine.open("r",{...args,target,input:"go"},"i") : engine.resume("r",args);
  }
  let handle = await run(true);
  void handle.waitForTerminal().catch(() => undefined);
  try {
    await vi.waitFor(() => expect(cut).toBe(true), {timeout:5000});
    const prefix = await journal.snapshot("r");
    expect(prefix?.facts.some(f => f.type === "input_accepted" && f.commandId === "X")).toBe(true);
    expect(prefix?.items.some(i => i.kind === "user_input" && i.metadata?.messages)).toBe(false);
    if (mode === "XY") add("Y");
    if (mode !== "direct") handle = await run(false);
  } finally { resume(); }
  expect((await handle.waitForTerminal()).status).toBe("completed");
  const ids = mode === "XY" ? ["X","Y"] : ["X"];
  expect(requests).toEqual([[], ids.map(id => "msg-" + id)]);
  expect((await journal.snapshot("r"))!.items.flatMap(i => i.kind === "user_input" && i.metadata?.messages ?
    (i.metadata.messages as Message[]).map(m => m.inputIdentity?.id) : [])).toEqual(ids);
}, 15000);

it("reads only the published original settlement in bounded pages, including after restart", async () => {
  const { fresh, journal, binding, modelPort, home } = await fixture();
  const storage = () => new FileArtifactSpillStore({rootDir:join(home,"output")});
  const spillPort = storage();
  const original = Buffer.from("0123456789".repeat(10000));
  const sha256 = createHash("sha256").update(original).digest("hex");
  const execute = vi.fn(async () => {
    const spillRef = await spillPort.writeSpill({chunks:[original],totalBytes:original.length,sha256});
    return { kind:"completed" as const, content:"output_truncated", spillRef, spillStatus:"spilled" as const,
      totalOutputBytes:original.length, outputTruncated:true, outputSha256:sha256 };
  });
  const engine = createAgentEngine({journal, modelPort, spillPort});
  const result = await (await engine.open("r",{target,input:"go",tools:[{...base, effectClass:"pure_read", execute}]},"i")).waitForTerminal();
  const ref = settlementBlock(result.settlements[0]!).spillRef!;
  expect(ref).toMatchObject({ sha256, totalBytes: original.length });
  const store = storage();
  const fetched = vi.spyOn(store,"readPage");
  const reader = executionAuthority(fresh(), store).readToolOutput!;
  const page = {ref,offset:5,limit:23};
  await expect(reader(binding,{...page,limit:65537})).rejects.toThrow();
  await expect(reader({...binding,inputDigest:"wrong"},page)).rejects.toThrow();
  await expect(reader(binding,{...page,ref:{...ref,callKey:"unrelated"}})).rejects.toThrow();
  expect(fetched).not.toHaveBeenCalled();
  expect(Buffer.from(await reader(binding,page))).toEqual(original.subarray(5,28));
  expect(Buffer.from(await reader(binding,{...page,offset:99990}))).toEqual(original.subarray(99990));
  fetched.mockRejectedValueOnce(Object.assign(Error("expired"),{code:"ENOENT"}));
  await expect(reader(binding,page)).rejects.toThrow("expired");
  expect(execute).toHaveBeenCalledOnce();
  expect((await journal.snapshot("r"))?.terminal?.status).toBe("completed");
});
