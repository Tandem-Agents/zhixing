import { createHash } from "node:crypto";
import { expect } from "vitest";
import { buildBuiltinRegistry } from "../../../../server/src/rpc/methods/index.js";
import { RpcSurfaceRegistry } from "../../../../server/src/rpc/surface-identity.js";

import { LARGE_NOTE_OUTPUT } from "./engine-issuance.js";

export async function checkPublishedPages(
  run: import("@zhixing-ai/core/contracts").ExecutionRef,
  owner: import("../../../../server/src/context.js").ServerInfoRuntimeBinding["readToolOutput"],
  retire: () => Promise<"cleared" | "pruned">,
  conversationRpc?: import("@zhixing-ai/server").FirstPartyConversationRpcRouter,
) {
  const registry=buildBuiltinRegistry();
  const rpcSurfaces = new RpcSurfaceRegistry();
  const server={
    version:"fixture",token:"test-output-only",rpcSurfaces,
    conversationRpc,serverInfoRuntime:{readToolOutput:owner},
  };
  const connection = (id:number) => ({ id, authenticated:false,loopback:true,closed:false, close(){} });
  const active = connection(1);
  const auth = (link:ReturnType<typeof connection>) => registry.dispatch("auth",
    {token:server.token,client:{id:"output-client"}},{server,connection:link} as never);
  const query = (input:unknown, connection = active) => registry.dispatch("session.toolOutput",input,
    {server,connection} as never);
  await auth(active);
  // Unregistered connections cannot learn routing or argument details.
  await expect(query({}, {...active})).rejects.toMatchObject({code:-32001});
  await expect(query({})).rejects.toMatchObject({code:-32602});
  const address={run,index:0};
  const item = await query(address) as { count:number;toolUseId:string;spillRef:import("@zhixing-ai/core/types").ToolOutputRef };
  expect(item.count).toBe(1);
  expect(item.spillRef.totalBytes).toBe(LARGE_NOTE_OUTPUT.length);
  const ref=item.spillRef;
  const page={ref,offset:0,limit:65536};
  const input={...address,page};
  await expect(query({...address,index:1})).rejects.toThrow();
  const raw: Buffer[]=[];
  for(let offset=0; offset<ref.totalBytes; offset+=page.limit) {
    const result=await query({...address,page:{...page,offset}}) as {base64:string;offset:number};
    expect(result.offset).toBe(offset);
    raw.push(Buffer.from(result.base64,"base64"));
    if (!offset) {
      // Replacing the client invalidates its old binding before page two.
      await auth(connection(2));
      await expect(query(input)).rejects.toThrow();
      await auth(active);
      const replay=await query(input) as {base64:string};
      expect(replay.base64===result.base64).toBe(true);
    }
  }
  expect(raw.map(b=>b.length)).toEqual([65536,65536,38928]);
  expect(Buffer.concat(raw).toString("utf8")===LARGE_NOTE_OUTPUT).toBe(true);
  expect(createHash("sha256").update(Buffer.concat(raw)).digest("hex")).toBe(ref.sha256);
  const changed = run.execution==="job"?{...run,anchorEpoch:run.anchorEpoch+1}:{...run,ownerEpoch:run.ownerEpoch+1};
  await expect(query({...input,run:changed})).rejects.toThrow();
  await expect(query(input,{...active})).rejects.toMatchObject({code:-32001});
  active.loopback=false;
  await expect(query(input)).rejects.toThrow();
  active.loopback=true;
  for (const invalid of [
    {ref:"output_truncated: "+ref.sha256},{limit:65537},{offset:-1},{offset:ref.totalBytes},
    {ref:{...ref,callKey:"another-call"}},{ref:{...ref,sha256:"a".repeat(64)}},
  ]) await expect(query({...address,page:{...page,...invalid}})).rejects.toThrow();
  if (await retire() === "cleared") await expect(query(address)).rejects.toThrow();
  await expect(query(input)).rejects.toThrow();
}
