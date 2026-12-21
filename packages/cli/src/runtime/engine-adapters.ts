import { join } from "node:path";
import {
  FileArtifactSpillStore,
  FileTransactionalJournal,
  ResourceLockCoordinator,
} from "@zhixing-ai/agent-engine/durable";
import { createProviderModelPort } from "@zhixing-ai/providers";
import { createBuiltinToolPort, reconcileDurableWriteReceipt } from "@zhixing-ai/tools-builtin";
import { createRuntimeExecution } from "@zhixing-ai/runtime-host";

/** Both host roles bind the same adapters. Only a started assignment may use durable effects. */
export function bindHostExecution(home?: string) {
  const root = home && join(home, "runtime", "engine");
  return createRuntimeExecution({
    ...(root
      ? {
          journal: new FileTransactionalJournal({ rootDir: join(root, "runs") }),
          readEffectReceipt: issued => reconcileDurableWriteReceipt(
            join(root, "runs", "receipts"), issued.callKey, issued),
          spillPort: new FileArtifactSpillStore({ rootDir: join(root, "output") }),
        }
      : {}),
    locks: new ResourceLockCoordinator(),
    model: createProviderModelPort,
    tools: (tools, workingDirectory, journal) =>
      createBuiltinToolPort(tools, {
        workingDirectory,
        ...(journal && {
          durableReceiptDir: join(journal.rootDir, "receipts"),
          fenceVerifier: journal.createFenceVerifier(),
        }),
      }),
  });
}
