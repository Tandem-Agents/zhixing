import { createTempDir } from "@zhixing-ai/test-utils";
import { expect, it } from "vitest";
import {
  createAgentEngine, MemoryJournal, FileTransactionalJournal, type JournalPort, type ModelPort,
} from "../durable.js";

const target = { provider: "mock", endpoint: "local", protocol: "openai-responses", model: "m", authDomain: "test" };

function forwarding(journal: JournalPort, authorityId?: string): JournalPort {
  return {
    isDurable: journal.isDurable, authorityId,
    openRun: journal.openRun.bind(journal), snapshot: journal.snapshot.bind(journal),
    read: journal.read.bind(journal), append: journal.append.bind(journal),
    admitStart: journal.admitStart!.bind(journal), commitMultiRun: journal.commitMultiRun!.bind(journal),
    claimRun: journal.claimRun!.bind(journal),
  };
}

it.each(["memory", "file"])("rejects a contradictory %s receipt before open, control and claim", async mode => {
  const journal = mode === "file"
    ? new FileTransactionalJournal({ rootDir: await createTempDir("contradiction") }) : new MemoryJournal();
  let sends = 0;
  const modelPort: ModelPort = {
    canContinue: () => false,
    async *stream() { sends++; yield { type: "turn_end", stopReason: "end_turn" }; },
  };
  const engine = createAgentEngine({ journal: forwarding(journal, "disagrees"), modelPort });
  await expect(engine.open("new", { target, input: "new" }, "initial")).rejects.toThrow(/authority/);
  expect(await journal.snapshot("new")).toBeUndefined();
  await journal.openRun({ runId: "existing", inputId: "i", payloadDigest: "old", writerEpoch: 1 });
  await expect(engine.resume("existing")).rejects.toThrow(/authority/);
  await expect(engine.submit("existing", "x", { type: "cancel" })).rejects.toThrow(/authority/);
  expect(await journal.snapshot("existing")).toMatchObject({ writerEpoch: 1, cancelAccepted: false });
  expect(sends).toBe(0);
}, 12_000);

it("decides detach and transfer retries by actual target storage, not prior use of a facade", async () => {
  const rootDir = await createTempDir("detach-target");
  const store = () => new FileTransactionalJournal({ rootDir });
  const journal = store();
  const other = new FileTransactionalJournal({ rootDir: await createTempDir("other-target") });
  let release!: () => void, arrived!: () => void, starts = 0;
  const here = new Promise<void>(done => { arrived = done; });
  const keep = new Promise<void>(done => { release = done; });
  const engine = createAgentEngine({
    journal,
    modelPort: { canContinue: () => false, async *stream() {
      if (++starts === 2) arrived();
      await keep;
      yield { type: "text_delta", text: "ok" };
      yield { type: "turn_end", stopReason: "end_turn" };
    } },
  });
  const parent = await engine.open("p", { target, input: "parent", limits: { deadlineMs: 15_000 } }, "i");
  const child = await engine.spawnSubRun!("p", { runId: "c", input: "child" }, "ci");
  const move = (targetJournal: JournalPort) => engine.detachSubRun!({
    targetJournal, parentRunId: "p", childRunId: "c", transferId: "promote", controllerId: "background",
  });
  try {
    await here;
    for (const denied of [forwarding(other), forwarding(other, journal.authorityId), forwarding(store(), "different")]) {
      await expect(move(denied)).rejects.toMatchObject({ code: "cross_authority_detach_rejected" });
    }
    const transferred = await move(forwarding(store()));
    expect(transferred.detached).toBe(true);
    expect(await move(forwarding(store()))).toEqual(transferred);
    expect(await move(store())).toEqual(transferred);
    await expect(move(forwarding(other))).rejects.toMatchObject({ code: "idempotency_conflict" });
    expect((await journal.snapshot("c"))?.facts.filter(f => f.type === "subrun_promoted_to_background")).toHaveLength(1);
  } finally {
    release();
    await Promise.all([parent.waitForTerminal(), child.waitForTerminal()]);
  }
}, 20_000);
