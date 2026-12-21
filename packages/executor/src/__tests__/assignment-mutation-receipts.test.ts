import { expect, it, vi } from "vitest";
import { LedgerProjectionHistoryStore } from "../ledger/projection-history-store.js";
import { ASSIGNMENT_ID, createHarness, DURABLE_IO_TEST_TIMEOUT_MS, ownerContext } from "./assignment-ledger-fixture.js";

it.each(["available", "unavailable"])("reads the original staged mutation after an acknowledgement loss (%s)", async mode => {
  const harness = await createHarness();
  await harness.ledger.dispatch(harness.dispatch.envelope, harness.dispatch.activation,
    ownerContext(ASSIGNMENT_ID, "executor.dispatch"));
  await harness.ledger.start(ASSIGNMENT_ID);
  const mutation = {
    domain: "session" as const, requestId: "one",
    mutation: { kind: "task-list-op" as const, op: { op: "set" as const,
      state: { items: [{ id: "task", content: "ship", status: "pending" as const }] } } },
  };
  const store = LedgerProjectionHistoryStore.prototype;
  const write = store.transactSealingEvidence;
  const commit = vi.spyOn(store, "transactSealingEvidence").mockImplementationOnce(
    async function (this: LedgerProjectionHistoryStore, ...args) {
      await write.apply(this, args);
      throw Error("interrupted after commit");
    });
  const read = vi.spyOn(store, "selectSealingEvidence");
  if (mode === "unavailable") read.mockRejectedValueOnce(Error("no read access"));
  try {
    const stage = harness.ledger.stageMutation(ASSIGNMENT_ID, mutation);
    if (mode === "available") await expect(stage).resolves.toMatchObject({
      kind: "assignment-mutation-staged", requestId: "one", recordSeq: 1,
    });
    else await expect(stage).rejects.toMatchObject({ effectFailedCleanly: false });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    read.mockRestore();
    commit.mockRestore();
  }
  expect(await harness.ledger.readStagedMutationOverlay(ASSIGNMENT_ID)).toMatchObject([{ requestId: "one", recordSeq: 1 }]);
  await expect(harness.ledger.stageMutation(ASSIGNMENT_ID, {
    ...mutation, mutation: { ...mutation.mutation, op: { op: "set", state: { items: [] } } },
  })).rejects.toThrow("conflicting payload");
}, DURABLE_IO_TEST_TIMEOUT_MS);
