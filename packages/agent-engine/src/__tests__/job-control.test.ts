import { expect, it, vi } from "vitest";
import { createTempDir } from "@zhixing-ai/test-utils";
import { createAgentEngine, FileTransactionalJournal, type EngineToolSpec, type ModelPort } from "../durable.js";

const target = { provider: "fixture", endpoint: "local", authDomain: "test", protocol: "openai-responses", model: "m" };
function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

it.each(["id only", "real transfer", "already settled", "wrong target", "wrong epoch", "claim lost", "parked prior", "retained local"] as const)(
  "keeps exactly one responsible controller for %s", async mode => {
    const rootDir = await createTempDir("job-controller");
    const entered = gate(), returnHandle = gate();
    const stopOld = vi.fn(async () => ({ writerStopped: true }));
    const stopNew = vi.fn(async () => ({ writerStopped: true }));
    const journal = new FileTransactionalJournal({ rootDir });
    const readState = () => journal.snapshot("r");
    // A claim after tool_settled can finish the run without ever acquiring a job handle.
    // Exercise recovery of the outstanding dispatch before the original driver can settle it.
    const displace = ["id only", "real transfer", "already settled", "wrong target", "wrong epoch"].includes(mode);
    const claimed = gate();
    const append = journal.append.bind(journal);
    if (displace) vi.spyOn(journal, "append").mockImplementation(async (...args) => {
      if (args[2] === 1 && args[3].some(e => e.kind === "fact" && e.event.type === "tool_settled")) await claimed.wait;
      return append(...args);
    });
    let dispatched: string | undefined;
    const queries: string[] = [];
    const tools: EngineToolSpec[] = [{
      name: "job", version: "1", schema: { type: "object" }, effectClass: "external",
      conflictDomain: "data", executionMode: "background_job", resolveResources: () => ["data:one"],
      async execute(_, ctx) {
        dispatched = ctx.callKey;
        entered.release();
        if (mode !== "parked prior" && mode !== "retained local") await returnHandle.wait;
        return {
          kind: "accepted", jobId: "worker", ownerEpoch: ctx.writerEpoch + (mode === "wrong epoch" ? 1 : 0),
          targetResources: [mode === "wrong target" ? "data:other" : "data:one"],
          deadlineMs: Date.now() + 30000, controlHandle: { cancel: stopOld },
        };
      },
      async reconcile(key) {
        queries.push(key);
        if (mode === "already settled") return { state: "committed", writerStopped: true, outcome: { kind: "completed", content: "ok" } };
        if (mode.startsWith("wrong")) return { state: "unknown" };
        return {
          state: "running", jobId: "worker", deadlineMs: Date.now() + 30000,
          ...(mode === "real transfer" ? { controlHandle: { cancel: stopNew } } : {}),
        };
      },
    }];
    const stream = vi.fn();
    const modelPort: ModelPort = { canContinue: () => false, async *stream() {
      stream();
      const id = { sourceIndex: 0, providerCallId: "job" };
      yield { type: "tool_call_start", ...id, name: "job" };
      yield { type: "tool_call_delta", ...id, argsFragment: "{}" };
      yield { type: "tool_call_end", ...id };
      yield { type: "turn_end", stopReason: "tool_use" };
    } };
    const owner = createAgentEngine({ journal, modelPort, autoResumeParked: false });
    const handle = await owner.open("r", { target, input: "job", tools, limits: { deadlineMs: 14000 } }, "input");
    const outcome = handle.waitForTerminal().catch(() => undefined);
    try {
      await entered.wait;
      if (mode === "parked prior" || mode === "retained local")
        await vi.waitFor(async () => expect((await readState())?.parked).toBe(true), { timeout: 5000 });
      await owner.submit("r", "cancel", { type: "cancel" });
      if (mode === "claim lost") {
        await journal.claimRun("r", undefined, "claimed-without-a-driver");
        returnHandle.release();
        await vi.waitFor(() => expect(stopOld).toHaveBeenCalledOnce(), { timeout: 5000 });
      }
      const peer = mode === "retained local" ? owner :
        createAgentEngine({ journal: new FileTransactionalJournal({ rootDir }), modelPort, autoResumeParked: false });
      const resumed = await peer.resume("r", { tools });
      claimed.release();
      if (mode === "retained local") {
        // Already-authorized local control must not wait out the three-second
        // takeover window that protects a genuinely displaced observer.
        await vi.waitFor(() => expect(stopOld).toHaveBeenCalledOnce(), { timeout: 1800 });
      }
      const terminal = await resumed.waitForTerminal();
      returnHandle.release();
      const retained = ["id only", "parked prior", "claim lost", "retained local"].includes(mode);
      if (retained) await vi.waitFor(() => expect(stopOld).toHaveBeenCalledOnce(), { timeout: 5000 });
      await outcome;
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(stopOld).toHaveBeenCalledTimes(retained ? 1 : 0);
      expect(stopNew).toHaveBeenCalledTimes(mode === "real transfer" ? 1 : 0);
      if (displace) expect(queries).toEqual([dispatched]);
      if (mode === "real transfer") expect((await readState())?.recoveredWriters?.[dispatched!]?.controllerEpoch).toBe(2);
      expect(stream).toHaveBeenCalledOnce();
      expect(terminal.settlements).toHaveLength(1);
      expect(terminal.status).toBe(mode === "already settled" ? "cancelled" : "uncertain");
      expect((await readState())?.terminal?.status).toBe(terminal.status);
      if (retained || mode === "real transfer") {
        await vi.waitFor(async () => expect(await journal.listUnverifiedWritersInDomain("data")).toHaveLength(0));
      }
    } finally { claimed.release(); returnHandle.release(); }
  }, 20000,
);
