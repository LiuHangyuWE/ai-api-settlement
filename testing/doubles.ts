import type { Gateway, Actors, Snapshot, SnapshotReader } from "../protocol/v1.ts";

// 未配置的路径一律失败，防止替身自动宣称某笔交易成功。
function missing(name:string):never { throw new Error("Test double missing: "+name); }
export function fakeGateway(overrides:Partial<Gateway>):Gateway {
  return {
    reserve:async()=>missing("reserve"), confirm:async()=>missing("confirm"),
    refuse:async()=>missing("refuse"), lookup:async()=>missing("lookup"),
    account:async()=>missing("account"), prepareClose:async()=>missing("prepareClose"),
    ...overrides
  };
}
export function fakeActors(overrides:Partial<Actors>):Actors {
  return {
    invoke:async()=>missing("invoke"), recover:async()=>missing("recover"),
    latest:async()=>missing("latest"), signClose:async()=>missing("signClose"),
    history:async()=>missing("history"), ...overrides
  };
}
export function readSequence(...sequence:(Snapshot|Error)[]):SnapshotReader {
  const pending = [...sequence];
  return async user=>{
    const item = pending.shift();
    if (!item) missing("next snapshot");
    if (item instanceof Error) throw item;
    if (item.user.toLowerCase() !== user.toLowerCase()) throw new Error("wrong user");
    return structuredClone(item);
  };
}
