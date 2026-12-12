import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it } from "vitest";
import { createAgentEngine, FileTransactionalJournal, type ModelPort } from "../durable.js";

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { open, wait };
}

it.each(["local", "remote", "compact", "missing"])(
  "checks child ownership at the actual parent seal (%s)", async mode => {
    const rootDir = await createTempDir("late-child");
    const journal = new FileTransactionalJournal({ rootDir });
    const peerJournal = new FileTransactionalJournal({ rootDir });
    const parentReady = gate(), childReady = gate(), finishChild = gate();
    const attempted = gate(), resumeCancel = gate(), first = gate(), next = gate(), finish = gate();
    const staged = gate(), submitDraft = gate();
    const drafting = mode === "compact" || mode === "missing";
    const commit = journal.commitMultiRun.bind(journal);
    journal.commitMultiRun = async ops => {
      if (ops.some(op => op.runId === "child" && op.entries.some(e =>
        e.kind === "fact" && e.event.type === "cancel_accepted"))) {
        attempted.open();
        await resumeCancel.wait;
      }
      return commit(ops);
    };
    const append = journal.append.bind(journal);
    const drafts: string[][] = [];
    journal.append = async (id, version, epoch, entries) => {
      for (const e of entries) {
        if (id === "parent" && e.kind === "fact" && e.event.type === "run_terminal") {
          drafts.push(e.event.terminal.unconfirmedEffects.map(u => u.callKey));
          staged.open();
          if (drafting) await submitDraft.wait;
        }
      }
      return append(id, version, epoch, entries);
    };
    let turns = 0;
    const modelPort: ModelPort = {
      canContinue: () => false,
      async *stream({ runId }) {
        if (runId === "child") { childReady.open(); await finishChild.wait; }
        else if (++turns === 1) { parentReady.open(); await first.wait; }
        else { next.open(); await finish.wait; }
        yield { type: "text_delta", text: "done" };
        yield { type: "turn_end", stopReason: "end_turn" };
      },
    };
    const engine = createAgentEngine({ journal, modelPort });
    const peer = mode === "local" ? engine : createAgentEngine({ journal: peerJournal, modelPort });
    const target = { provider: "fixture", endpoint: "local", model: "m", authDomain: "test", protocol: "openai-responses" };
    const parent = await engine.open("parent", { target, input: "go" }, "p");
    await parentReady.wait;
    const child = await engine.spawnSubRun!("parent", { runId: "child", input: "work" }, "c");
    try {
      await childReady.wait;
      first.open();
      await attempted.wait;
      if (drafting) {
        await staged.wait;
        expect(drafts).toEqual([["subrun:child"]]);
      } else {
        expect((await engine.submit(parent, "extra", {
          type: "append_input", parts: [{ type: "text", text: "one more" }],
        })).status).toBe("accepted_in_run");
        await next.wait;
      }
      if (mode !== "missing") {
        expect((await peer.detachSubRun!({
          parentRunId: "parent", childRunId: "child", controllerId: "new", transferId: "t",
        })).detached).toBe(true);
        if (mode === "compact") await peerJournal.compactRun("parent");
        resumeCancel.open();
        finishChild.open();
        expect((await child.waitForTerminal()).status).toBe("completed");
        if (mode === "remote") await engine.submit(parent, "cancel", { type: "cancel" });
      }
      finish.open();
      submitDraft.open();
      const terminal = await parent.waitForTerminal();
      expect(terminal.cancelAccepted).toBe(mode === "remote");
      expect(terminal.status).toBe(mode === "missing" ? "uncertain" : mode === "remote" ? "cancelled" : "completed");
      expect(terminal.unconfirmedEffects.map(u => u.callKey)).toEqual(mode === "missing" ? ["subrun:child"] : []);
      if (mode === "compact") expect(drafts.at(-1)).toEqual([]);
      resumeCancel.open();
      finishChild.open();
      await child.waitForTerminal();
      expect((await parent.getSnapshot())?.terminal).toEqual(terminal);
    } finally {
      first.open(); finish.open(); submitDraft.open(); resumeCancel.open(); finishChild.open();
    }
  }, 15_000,
);
