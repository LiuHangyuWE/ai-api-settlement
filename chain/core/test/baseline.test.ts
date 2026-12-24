import test from "node:test";
import assert from "node:assert/strict";
import { Interface } from "ethers";
import { artifact } from "../../../testing/evm.ts";
import { sample } from "../../../testing/sample.ts";
import { voucherTypes } from "../../../protocol/typed.ts";

test("A 接口基线 | 共享票据可编码为金库 calldata",()=>{
  const { a45 } = sample();
  const abi = new Interface(artifact("core/VaultCore.sol","VaultCore").abi);
  const fields = abi.getFunction("settle")!.inputs[0].components![0].components!;
  assert.deepEqual(fields.map(({name,type})=>({name,type})),voucherTypes.Voucher);
  const tx = abi.encodeFunctionData("settle",[a45]);
  const [ticket] = abi.decodeFunctionData("settle",tx);
  assert.equal(ticket.voucher.cumulativeAmount,4500n);
  assert.equal(ticket.signature,a45.signature);
  assert(abi.hasFunction("getAccountSnapshot(address)"));
  assert(abi.hasFunction("open(uint256,address)"));
});
