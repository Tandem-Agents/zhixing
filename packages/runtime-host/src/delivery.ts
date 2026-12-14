import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  atomicWriteJsonFile,
  type JournalRunSnapshot,
  type FileTransactionalJournal,
} from "@zhixing-ai/agent-engine/durable";
import type { AssignmentEngineRun } from "@zhixing-ai/core/contracts";
import type { PostTurnControlOutcome, RunResult } from "@zhixing-ai/core/types";
import type { WindowCompact } from "@zhixing-ai/core/context";
import { mergePostTurnControl } from "@zhixing-ai/orchestrator/runtime";
import { digest } from "./engine-transcript.js";

type Checkpoint = { readonly basePrefixDigest: string; readonly summaryText: string };
type Attachment = {
  readonly input: string;
  readonly controls?: readonly { readonly key: string; readonly value: PostTurnControlOutcome }[];
  readonly windows?: readonly { readonly base: string; readonly value: WindowCompact }[];
};

/** Only host fields absent from the canonical transcript. A note is not a tool receipt or an accepted checkpoint. */
export async function bindDelivery(
  journal: FileTransactionalJournal | undefined,
  run: AssignmentEngineRun | undefined,
) {
  const file =
    journal && run
      ? join(journal.rootDir, "assignments", digest(run.binding.runId) + ".delivery")
      : undefined;
  const input = run?.binding.inputDigest ?? "";
  let state: Attachment = { input };
  if (file && run?.mode !== "open") {
    let raw: string | undefined;
    try {
      raw = await readFile(file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (raw) {
      const { payload, hash } = JSON.parse(raw);
      if (hash !== digest(JSON.stringify(payload)) || payload.input !== input)
        throw Error("提交依据与本次委托不匹配");
      state = payload;
    }
  }
  let writing: Promise<void> | undefined;
  const save = (next: Attachment) => {
    state = structuredClone(next);
    if (!file) return;
    const record = { payload: state, hash: digest(JSON.stringify(state)) };
    const persist = () => atomicWriteJsonFile(file, record, { sync: true });
    return (writing = writing ? writing.then(persist) : persist());
  };
  function acceptedWindow(checkpoint: Checkpoint) {
    const saved = state.windows?.find(
      (w) => w.base === checkpoint.basePrefixDigest && w.value.summary === checkpoint.summaryText,
    );
    if (!saved) throw new Error("缺少已经采纳的窗口重构依据");
    return saved.value;
  }
  return {
    acceptedWindow,
    async control(key: string, value?: PostTurnControlOutcome) {
      if (!value || value.intent.kind === "propose_advancement") return;
      const controls = state.controls ?? [];
      const prior = controls.find(entry => entry.key === key);
      if (prior) {
        if (JSON.stringify(prior.value) !== JSON.stringify(value)) throw Error("同一调用的业务意图不一致");
        return;
      }
      await save({ ...state, controls: [...controls, { key, value }] });
    },
    async window(base: string, value: WindowCompact, prior?: Checkpoint) {
      // Keep the last accepted instruction until the new candidate actually replaces it.
      const windows = prior ? [{ base: prior.basePrefixDigest, value: acceptedWindow(prior) }] : [];
      await save({ ...state, windows: [...windows, { base, value }] });
    },
    finish(current: JournalRunSnapshot, result: RunResult): RunResult {
      if (result.agentResult.reason !== "completed") return result;
      const checkpoint = current.items.findLast((item) => item.kind === "compaction_checkpoint");
      const window = checkpoint && acceptedWindow(checkpoint);
      let posted: PostTurnControlOutcome | undefined;
      if (state.controls?.length) {
        const controls = new Map(state.controls.map(entry => [entry.key, entry.value]));
        for (const item of current.terminal?.settlements ?? []) {
          const intent = controls.get(item.callKey);
          if (intent && item.executionStarted && !item.isError && !item.nested)
            posted = mergePostTurnControl(posted, intent);
        }
      }
      const pending = result.pendingPostTurnControl ?? posted;
      return {
        ...result,
        ...(window && { windowCompact: window }),
        ...(pending && {
          pendingPostTurnControl: pending,
          runRecord: { ...result.runRecord, postTurnControl: pending },
        }),
      };
    },
  };
}
export type Delivery = Awaited<ReturnType<typeof bindDelivery>>;
