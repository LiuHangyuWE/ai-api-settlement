import test from "node:test";
import assert from "node:assert/strict";
import { verifyTypedData } from "ethers";
import { domain,voucherDigest,voucherTypes,closeTypes,uint } from "../../protocol/typed.ts";
import { sample } from "../../testing/sample.ts";
import { fakeGateway } from "../../testing/doubles.ts";

test("D 接口基线 | 三张消费票、两份关账签名和丢回复核对",async()=>{
  const {manifest:m, a45, a50, b15, confirmed, close} = sample();
  for (const t of [a45,a50,b15])
    assert.equal(verifyTypedData(domain(m),voucherTypes,t.voucher,t.signature),m.session);
  for (const [sig,who] of [[close.sigA,m.providerA],[close.sigB,m.providerB]])
    assert.equal(verifyTypedData(domain(m),closeTypes,close.list,sig),who);
  const gate = fakeGateway({lookup:async()=>confirmed});
  const r = await gate.lookup(confirmed.requestId);
  assert.equal(r.digest,voucherDigest(m,a45.voucher));
  assert.equal(uint(a50.voucher.cumulativeAmount)-uint(a45.voucher.cumulativeAmount),500n);
  for (const bad of ["-1","0.05","5e1","01","",String(2n**256n)]) assert.throws(()=>uint(bad));
});
