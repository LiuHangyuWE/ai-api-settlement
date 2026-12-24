import Fastify from "fastify";
import { httpGateway, mountGateway } from "../protocol/http.ts";
import { fakeGateway } from "./doubles.ts";
import { sample } from "./sample.ts";
import assert from "node:assert/strict";

// 使用真实 HTTP，网关仅回放一组预录响应。没有合约、SQLite 记账或资金转移。
export async function checkLoopback() {
  const {reservation,confirmed,account,a45,manifest} = sample();
  const server = Fastify();
  const api = fakeGateway({
    async reserve(input) {
      assert.deepEqual(input,reservation);
      return {requestId:input.requestId,status:"RESERVED",digest:null};
    },
    async refuse(id,data) {
      assert.equal(id,reservation.requestId);
      assert.deepEqual(data,{reason:"DECLINED"});
      return {requestId:id,status:"AWAITING_SIGNATURE",digest:null};
    },
    async prepareClose(user,epoch) {
      assert.equal(user,reservation.user);
      assert.equal(epoch,reservation.epoch);
      return {status:"READY",list:{user,epoch,providerA:manifest.providerA,totalA:"4500",
        providerB:manifest.providerB,totalB:"0"}};
    },
    async confirm(id,data) {
      assert.equal(id,reservation.requestId);
      assert.deepEqual(data,{fee:"4500",ticket:a45});
      return confirmed;
    },
    async lookup(id) {assert.equal(id,reservation.requestId);return confirmed;},
    async account(user) {assert.equal(user,reservation.user);return account;}
  });
  mountGateway(server,api);
  try {
    const base = await server.listen({host:"127.0.0.1",port:0});
    const http = httpGateway(base);
    const r = await http.reserve(reservation);
    assert.equal(r.status,"RESERVED");
    const declined = await http.refuse(r.requestId,{reason:"DECLINED"});
    assert.equal(declined.status,"AWAITING_SIGNATURE");
    const result = await http.confirm(r.requestId,{fee:"4500",ticket:a45});
    assert.deepEqual(result, await http.lookup(r.requestId));
    assert.deepEqual(await http.account(reservation.user),account);
    const closing = await http.prepareClose(reservation.user,reservation.epoch);
    assert.equal(closing.status,"READY");
    assert.equal(closing.list.totalA,account.registeredA);
    return {requestId:r.requestId,status:result.status,available:account.available};
  } finally { await server.close(); }
}
