import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { mountGateway, GatewayError } from "../../protocol/http.ts";
import { fakeGateway, readSequence } from "../../testing/doubles.ts";
import { sample } from "../../testing/sample.ts";

test("C 接口基线 | 快照替身、SQLite 整数字符串与 HTTP 错误码",async()=>{
  const {snapshot,reservation} = sample();
  const read = readSequence(snapshot,new Error("offline"));
  const db = new DatabaseSync(":memory:");
  const server = Fastify();
  try {
    const first = await read(snapshot.user);
    await assert.rejects(read(snapshot.user),/offline/);
    db.exec("CREATE TABLE probe(amount TEXT); BEGIN IMMEDIATE;");
    db.prepare("INSERT INTO probe VALUES (?)").run(first.balance);
    db.exec("COMMIT");
    assert.equal(db.prepare("SELECT amount FROM probe").get()?.amount,"10000");
    mountGateway(server,fakeGateway({ reserve:async()=>{throw new GatewayError("NO_BUDGET");} }));
    const r = await server.inject({method:"POST",url:"/reservations",payload:reservation});
    assert.equal(r.statusCode,409);
    assert.equal(r.json().code,"NO_BUDGET");
  } finally { db.close(); await server.close(); }
});
