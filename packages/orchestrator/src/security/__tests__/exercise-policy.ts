import { randomUUID } from "node:crypto";
import { createToolSecurity, type ToolSecurityOptions } from "../secure-executor.js";

/** Exercise the individual policy phases. Full engine and durable interaction cases use the real host. */
export function invokeWithPolicy(options: ToolSecurityOptions): ToolSecurityOptions["originalExecute"] {
  const security = createToolSecurity(options);
  return async (tool, args, ctx) => {
    const initial = await security.inspect(tool, args, ctx);
    if (initial.needsConfirmation) {
      const now = Date.now();
      const decision = await initial.confirm({
        requestId: randomUUID(),
        requestedAtMs: now,
        deadlineMs: now + 30_000,
      });
      if (decision !== "steward" && decision.kind === "edit-then-allow")
        throw Error("Edited arguments require the runtime");
    }
    const final = await security.inspect(tool, args, ctx, false);
    return final.execute(ctx);
  };
}
