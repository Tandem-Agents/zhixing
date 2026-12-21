import { invokeWithPolicy } from "../../../orchestrator/src/security/__tests__/exercise-policy.js";
import { afterEach, describe, expect, it } from "vitest";
import { Writable } from "node:stream";
import { createTempDir } from "@zhixing-ai/test-utils";
import { LogRecorder, type LogRecord } from "@zhixing-ai/core/logging";
import { LocalLogStore } from "../../../core/src/logging/storage.js";
import { LogApplication } from "../../../core/src/logging/application.js";
import { createEventBus } from "@zhixing-ai/core/events";
import type { AgentEventMap, ToolDefinition } from "@zhixing-ai/core/types";
import { ConfirmationBroker } from "@zhixing-ai/core/confirmation";
import { SecurityPipeline, BoundaryRegistry } from "@zhixing-ai/core/security";
import { MockLLMProvider } from "@zhixing-ai/core/test-support/mock-provider";
import { userMessage } from "@zhixing-ai/core/types";
import { openSession } from "../runtime/__tests__/engine-probe.js";
import { createKernelLogFactory, observeKernelRun, observeProviderCall } from "../../../orchestrator/src/runtime/logging.js";
import { runContextStorage } from "../../../orchestrator/src/runtime/run-context.js";
import { recordingFixture } from "../../../core/src/logging/__tests__/recording.js";
import { createDeviceCapacityRuntime } from "../__tests__/device-capacity-fixture.js";
import { LogFilesProcess } from "./files-process.js";
import { SHIPPED_LOG_SOURCES, LOCAL_LOG_OWNER } from "./access.js";
import { observeBackgroundOutput, STDIO_LOG_SOURCE } from "./stdio.js";
import { recordRuntimeFailure, recordStartupFailure, RUNTIME_LOG_SOURCE } from "./runtime.js";

const close: Array<() => Promise<void>> = [];
afterEach(async () => { for (const action of close.splice(0).reverse()) await action(); });
async function fixture() {
  const home = await createTempDir("logging-production");
  const store = new LocalLogStore({ files: new LogFilesProcess(home), capacity: createDeviceCapacityRuntime(home).arbiter });
  const recorder = new LogRecorder(store);
  const ports = createKernelLogFactory(recorder.bind.bind(recorder))({ conversationId: "conversation-one", refs: [{ kind: "run", id: "run-one" }] });
  const bus = createEventBus<AgentEventMap>();
  const unobserve = observeKernelRun(bus, ports.kernel);
  close.push(async () => { unobserve(); await recorder.close(5000); });
  await recorder.start(1000);
  return { home, store, recorder, ports, bus, app: new LogApplication(store, () => LOCAL_LOG_OWNER, SHIPPED_LOG_SOURCES) };
}
function invoke(f:Awaited<ReturnType<typeof fixture>>, tools:ToolDefinition[], calls:[string,string][],abortSignal?:AbortSignal) {
  return openSession({
    provider:new MockLLMProvider([{toolCalls:calls.map(([name,id])=>({name,id,input:{}}))},{text:"finished"}]),
    model:"mock-model", tools, messages:[userMessage("exercise tools")], eventBus:f.bus,workingDirectory:f.home,abortSignal,
  });
}
const tool = (name: string, call: ToolDefinition["call"]): ToolDefinition => ({ name, description: "fixture", inputSchema: { type: "object" }, call });
async function drain(generator: AsyncGenerator<any, any>) { const output = []; for (;;) { const step = await generator.next(); if (step.done) return { output, result: step.value }; output.push(step.value); } }
async function records(f: Awaited<ReturnType<typeof fixture>>): Promise<readonly LogRecord[]> { await f.recorder.flush(5000); expect(f.recorder.health().captureFailures).toBe(0); return (await f.app.search({ ref: { kind: "run", id: "run-one" } })).records; }

describe("production boundaries through Recorder, native Store and public reader", () => {
  it("keeps finite startup causes and retry errors without copying configuration or losing redaction", async () => {
    const logs = recordingFixture(), port = logs.bind(RUNTIME_LOG_SOURCE, { scope: "storage" });
    recordStartupFailure(port, { kind: "semantic-error", filePath: "not-retained", issues: [{ field: "model", reason: "invalid selection" }] } as never);
    recordStartupFailure(port, { kind: "non-tty", missingLabels: ["模型提供商"] });
    recordStartupFailure(port, { kind: "cancelled" });
    recordRuntimeFailure(port, Error("connect failed; token=private-value"), "host-connection-failed", 2);
    port.record({ event: "hostConnected", data: { attempt: 3 } });
    const hostile = new Error("original");
    Object.defineProperty(hostile, "message", { get() { throw Error("hostile getter"); } });
    expect(() => recordRuntimeFailure(port, hostile, "host-connection-failed", 4)).not.toThrow();
    await logs.finish();
    expect(logs.records().filter(record => record.event === "failed")).toHaveLength(4);
    expect(logs.records()).toContainEqual(expect.objectContaining({ data: { reason: "host-connection-failed", attempt: 4, failure: { category: "unreadable-error" } } }));
    expect(logs.records()).toContainEqual(expect.objectContaining({ data: { reason: "semantic-error", issues: [{ field: "model", reason: "invalid selection" }] } }));
    expect(logs.records()).toContainEqual(expect.objectContaining({ data: { reason: "non-tty", missing: ["模型提供商"] } }));
    expect(logs.records()).toContainEqual(expect.objectContaining({ event: "hostConnected", data: { attempt: 3 } }));
    expect(logs.recorder.health().captureFailures).toBe(0);
    expect(JSON.stringify(logs.records())).not.toMatch(/private-value|not-retained/);
  });
  it("retains scheduler refusal and in-flight unknown outcomes without duplicating model results", async () => {
    const f = await fixture();
    const task = { ...tool("Task", async () => ({ content: "ok" })), maxCallsPerTurn: 1 };
    const batch = await drain(invoke(f,[task],[["Task","first"],["Task","limited"]]));
    expect(batch.output.filter(item => item.type === "tool_end")).toHaveLength(2);
    const abort = new AbortController();
    const effect = tool("effect", async () => { abort.abort(); throw Error("remote interruption; token=private-value"); });
    const interrupted = await drain(invoke(f,[effect],[["effect","inflight"],["effect","never-started"]],abort.signal));
    const ends = interrupted.output.filter(item => item.type === "tool_end").map(event => event.id);
    expect(ends).toHaveLength(2);
    expect(new Set(ends).size).toBe(2);
    const limited = batch.output.find(item => item.type === "tool_end" && item.result.isError);
    expect(limited).toBeDefined();
    expect(interrupted.result.reason).not.toBe("completed");
    const all = await records(f);
    for (const [id, result] of [[limited.id, "refused"], [ends[0], "unknown"], [ends[1], "cancelled"]]) {
      expect(all).toContainEqual(expect.objectContaining({ event: "toolFinished", result, refs: expect.arrayContaining([{ kind: "toolCall", id }]) }));
    }
    expect(JSON.stringify(all)).not.toContain("private-value");
  }, 15000);
  it("captures known completion before the consumer cancels and retains parallel success", async () => {
    const f = await fixture();
    const abort = new AbortController();
    const success = tool("success", async () => ({ content: "done" }));
    const generator = invoke(f,[success],[["success","consumer-cancel"]],abort.signal);
    let delivered: string;
    for (;;) { const step = await generator.next(); if (step.done) throw Error("missing result"); if (step.value.type === "tool_end") { delivered = step.value.id; abort.abort(); await generator.return(undefined as never); break; } }
    const parallelAbort = new AbortController();
    let done!: () => void;
    const completed = new Promise<void>(resolve => { done = resolve; });
    const first = { effectClass:"pure_read" as const, conflictDomain:"one", ...tool("first", async () => { done(); return { content: "done" }; }), isParallelSafe: true };
    const second = { effectClass:"stateful_local" as const, conflictDomain:"two", ...tool("second", async () => { await completed; await new Promise(resolve => setImmediate(resolve)); parallelAbort.abort(); throw Error("cancelled effect"); }), isParallelSafe: true };
    const parallel = await drain(invoke(f,[first,second],[["first","first"],["second","second"]],parallelAbort.signal));
    const paired = parallel.output.filter(item => item.type === "tool_end");
    expect(paired.filter(item => !item.result.isError).map(event => event.name)).toEqual(["first"]);
    const firstId = paired.find(e => e.name === "first").id;
    const secondId = paired.find(e => e.name === "second").id;
    expect(new Set([delivered, firstId, secondId]).size).toBe(3);
    expect(parallel.result.reason).not.toBe("completed");
    const all = await records(f);
    for (const [id, result] of [[delivered, "success"], [firstId, "success"], [secondId, "unknown"]]) expect(all.filter(item => item.event === "toolFinished" && item.refs.some(ref => ref.kind === "toolCall" && ref.id === id))).toEqual([expect.objectContaining({ result })]);
  }, 15000);
  it.each(["deny", "cancelled", "allow-once"] as const)("records the actual broker decision %s with its call identity", async (decision) => {
    const f = await fixture();
    let invoked = 0;
    const bash = { ...tool("bash", async () => { invoked++; return { content: "done" }; }), needsPermission: true, permissionArgumentKey: "command" };
    const broker = new ConfirmationBroker();
    broker.onRequest(request => queueMicrotask(() => broker.resolve(request.id, { kind: decision } as never)));
    const execute = invokeWithPolicy({ pipeline: new SecurityPipeline({ sessionType: "interactive", toolBoundaryRegistry: BoundaryRegistry.fromTools([bash]) }), securityApproval: { contextId: { kind: "main" }, persistentApprovals: false, recordApproval: async () => ({ kind: "recorded" }) }, broker, originalExecute: (selected, input, context) => selected.call(input, context) });
    await runContextStorage.run({ bus: f.bus, lineage: "main", logPorts: f.ports }, async () => { try { await execute(bash, { command: "curl https://example.com" }, { workingDirectory: f.home, toolCallId: "confirmed-call" }); } catch { /* expected refusal */ } });
    expect(invoked).toBe(decision === "allow-once" ? 1 : 0);
    const all = await records(f);
    expect(all).toContainEqual(expect.objectContaining({ event: "permission", result: decision === "allow-once" ? "success" : decision === "cancelled" ? "cancelled" : "refused", refs: expect.arrayContaining([{ kind: "toolCall", id: "confirmed-call" }]) }));
  }, 15000);
  it("preserves a provider's original exception when its error projection fails", async () => {
    const logs = recordingFixture();
    const ports = createKernelLogFactory(logs.bind)({});
    const cause = new Error("original");
    Object.defineProperty(cause, "message", { get() { throw Error("bad getter"); } });
    const generator = observeProviderCall(async function* () { throw cause; }, { model: "test", messages: [] } as never, "fixture", ports.provider);
    try { await generator.next(); throw Error("should reject"); } catch (error) { expect(error).toBe(cause); }
    await logs.finish();
    expect(logs.recorder.health().captureFailures).toBe(1);
  });
  it("contains unclassified background output while preserving write callbacks and validation", async () => {
    const logs = recordingFixture(), raw: string[] = [];
    const stream = new Writable({ write(chunk, _encoding, done) { raw.push(String(chunk)); done(); } });
    const stop = observeBackgroundOutput(logs.bind(STDIO_LOG_SOURCE, { scope: "storage" }), [["stdout", stream as never]]);
    await new Promise<void>((resolve, reject) => stream.write("token=private-output", error => error ? reject(error) : resolve()));
    expect(() => stream.write({ invalid: true } as never)).toThrow();
    stop();
    await new Promise<void>((resolve, reject) => stream.write("late-private-output", error => error ? reject(error) : resolve()));
    await logs.finish();
    expect(raw.join("")).toBe("");
    expect(logs.records()).toHaveLength(1);
    expect(logs.records()[0]?.data).toMatchObject({ stream: "stdout", size: 20 });
    expect(JSON.stringify(logs.records())).not.toContain("private-output");
  });
});
