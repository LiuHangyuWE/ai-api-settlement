import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
const areas = {A:"chain/core", B:"chain/exit", C:"gateway", D:"actors", E:"lab"};
const args = process.argv.slice(2).map(s=>s.toUpperCase());
const parts = args.length ? [...new Set(args)] : Object.keys(areas);
if (parts.some(k=>!Object.hasOwn(areas,k))) {
  console.error("示例用法  npm test -- A B");
  process.exit(2);
}
if (parts.some(k=>k==="A" || k==="B")) {
  const selected = parts.filter(k=>["A","B"].includes(k));
  const scope = selected.length===1 ? [selected[0]==="A"?"core":"exit"] : [];
  const build = spawnSync(process.execPath,["tools/compile.mjs", ...scope],{stdio:"inherit"});
  if (build.error) throw build.error;
  if (build.status!==0) process.exit(build.status ?? 1);
}
const files = [];
for (const part of parts) {
  const base = areas[part];
  const tests = readdirSync(base,{recursive:true})
    .filter(f=>f.endsWith(".test.ts") || f.endsWith(".test.mjs")).sort();
  if (!tests.length) throw new Error("未找到测试 " + base);
  for (const t of tests) files.push(join(base,t));
}
const result = spawnSync(process.execPath,["--test","--test-concurrency=1",...files],{stdio:"inherit"});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
