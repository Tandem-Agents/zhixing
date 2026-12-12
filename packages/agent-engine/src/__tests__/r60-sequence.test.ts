import { expect, it } from "vitest";
import { RunCommitChannel } from "../commit-channel.js";
import { type FactEvent, type ToolSettlementItem, emptyNormalizedUsage } from "../contracts.js";
import { DualSpeedEventHub, MemoryJournal } from "../memory-journal.js";

const runId = "sequence";
const fact = { channel: "fact", runId, version: 0 } as const;

async function open() {
  const journal = new MemoryJournal();
  await journal.openRun({ runId, inputId: "initial", payloadDigest: "initial", writerEpoch: 1 });
  const channel = new RunCommitChannel(runId, journal, 1, 0, new DualSpeedEventHub(), fn => fn());
  return { journal, channel };
}

it("orders an already drafted command and settlement after a same-epoch multi-run commit", async () => {
  const { channel, journal } = await open();
  const spawn = channel.runSerialized(async () => {
    const event: FactEvent = {
      ...fact, version: 1, seq: channel.nextSeq(), type: "subrun_spawned",
      childRunId: "child", depth: 1, contextMode: "isolated",
    };
    await journal.commitMultiRun([{ runId, writerEpoch: 1, expectedVersion: 0, entries: [{ kind: "fact", event }] }]);
    channel.syncExternalCommit(1, [event]);
  });
  // This batch reserves its numbers synchronously while spawn owns the first queue position.
  const acceptedSeq = channel.nextSeq();
  const settlement: ToolSettlementItem = {
    kind: "tool_settlement", seq: channel.nextSeq(), callKey: "read", providerCallId: "read",
    toolName: "read", status: "ok", isError: false, content: [],
  };
  const pairedSeq = channel.nextSeq();
  const terminalSeq = channel.nextSeq();
  const published: FactEvent[] = [];
  const draft = channel.commitEntries([
    { kind: "fact", event: { ...fact, seq: acceptedSeq, type: "cancel_accepted", commandId: "cancel" } },
    { kind: "command_receipt", commandId: "cancel", digest: "cancel",
      receipt: { runId, commandId: "cancel", status: "consumed", acceptedSeq } },
    { kind: "canonical", item: settlement },
    { kind: "fact", event: { ...fact, seq: pairedSeq, type: "tool_settled", settlement } },
    { kind: "fact", event: { ...fact, seq: terminalSeq, type: "run_terminal", terminal: {
      runId, version: 0, terminalSeq, status: "cancelled", cancelAccepted: true, finalOutputText: "",
      settlements: [settlement], unconfirmedEffects: [], unconsumedInputs: [], usage: emptyNormalizedUsage(),
    } } },
  ], { onFactCommitted: event => published.push(event) });
  await Promise.all([spawn, draft]);
  const snap = (await journal.snapshot(runId))!;
  const [spawned, cancelled, settled, terminal] = snap.facts;
  const paired = snap.items[0]!;
  const order = [spawned!.seq, cancelled!.seq, paired.seq, settled!.seq, terminal!.seq];
  expect(order.every((seq, i) => i === 0 || seq > order[i - 1]!)).toBe(true);
  expect(published).toEqual(snap.facts.slice(1));
  const receipt = (await journal.read(runId, 0)).find(row => row.entry.kind === "command_receipt");
  expect(receipt?.entry).toMatchObject({ receipt: { acceptedSeq: cancelled!.seq } });
  expect(settled).toMatchObject({ settlement: paired });
  expect(snap.terminal).toMatchObject({ terminalSeq: terminal!.seq, settlements: [paired] });
  expect(channel.nextSeq()).toBeGreaterThan(terminal!.seq);
});

it("orders a draft after a pending outcome drained first without any version conflict", async () => {
  const { channel, journal } = await open();
  const draft = channel.commitEntries([{ kind: "fact", event: {
    ...fact, type: "permission_revoked", seq: channel.nextSeq(), commandId: "revoke",
  } }]);
  const delivered = channel.commitKnownOutcome([{ kind: "canonical", item: {
    kind: "user_input", seq: channel.nextSeq(), commandId: "note", parts: [],
  } }]);
  await Promise.all([draft, delivered]);
  const snap = (await journal.snapshot(runId))!;
  expect(snap.facts[0]!.seq).toBeGreaterThan(snap.items[0]!.seq);
});
