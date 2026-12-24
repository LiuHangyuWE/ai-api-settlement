import test from "node:test";
import assert from "node:assert/strict";
import { deploy, isolatedChain } from "../../../testing/evm.ts";
import { sample } from "../../../testing/sample.ts";
import { closeTypes } from "../../../protocol/typed.ts";

test("B 接口基线 | 独立部署测试账本并推进区块时间",async()=>{
  const {rpc,helpers,close} = await isolatedChain();
  try {
    const {manifest:m, snapshot} = sample();
    const contract = await deploy(await rpc.getSigner(), "exit/test/ExitHarness.sol","ExitHarness",
      [m.providerA,m.providerB]);
    const fields = contract.interface.getFunction("cooperativeExit")!.inputs[0].components!;
    assert.deepEqual(fields.map(({name,type})=>({name,type})),closeTypes.Close);
    const state = {...snapshot,phase:1,balance:"5000",settledA:"5000"};
    await (await contract.getFunction("seed")(m.user,state,0)).wait();
    const stored = await contract.getFunction("read")(m.user);
    assert.equal(stored.balance,5000n);
    const before = await helpers.time.latest();
    await helpers.time.increase(86400);
    assert.ok((await helpers.time.latest()) >= before + 86400);
  } finally { await close(); }
});
