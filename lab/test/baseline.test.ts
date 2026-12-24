import test from "node:test";
import assert from "node:assert/strict";
import { checkLoopback } from "../../testing/loopback.ts";
import { fakeActors } from "../../testing/doubles.ts";
import { sample } from "../../testing/sample.ts";

test("E 接口基线 | 临时端口回放与独立票据读取", async()=>{
  const {b15,manifest} = sample();
  const {available} = await checkLoopback();
  assert.equal(available,"5500");
  const actors = fakeActors({latest:async p=>p===manifest.providerB?b15:null});
  assert.deepEqual(await actors.latest(manifest.providerB),b15);
  assert.equal(await actors.latest(manifest.providerA),null);
  await assert.rejects(actors.history(manifest.providerA),/Test double missing/);
});
