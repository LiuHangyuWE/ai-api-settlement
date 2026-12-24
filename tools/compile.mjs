import fs from "node:fs";
import path from "node:path";
import solc from "solc";

// npm 锁文件提供编译器。保留相对源文件路径，避免不同模块出现同名合约时覆盖。
const scope = process.argv[2];
if (scope && !["core","exit"].includes(scope)) throw new Error("unknown compilation scope");
const files = fs.readdirSync("chain",{recursive:true})
  .filter(f=>f.endsWith(".sol") && (!scope || [scope,"shared"].includes(f.split(path.sep)[0])))
  .sort();
const sources = {};
for (const file of files) {
  const name = "chain/" + file.split(path.sep).join("/");
  sources[name] = { content: fs.readFileSync(name, "utf8") };
}
const input = {
  language:"Solidity", sources,
  settings: {
    optimizer:{enabled:true,runs:200}, evmVersion:"cancun",
    outputSelection:{"*":{"*":["abi","evm.bytecode.object"]}}
  }
};
const result = JSON.parse(solc.compile(JSON.stringify(input), {
  import(name) {
    if (!name.startsWith("@openzeppelin/contracts/") || name.includes(".."))
      return { error:"Unknown import: " + name };
    try { return { contents: fs.readFileSync("node_modules/" + name,"utf8") }; }
    catch { return { error:"Missing file: " + name }; }
  }
}));
for (const e of result.errors ?? []) {
  // 初始占位函数的参数尚未使用。
  if (e.severity === "error" || !["5667","2018"].includes(e.errorCode))
    console.error(e.formattedMessage);
}
if (result.errors?.some(e=>e.severity==="error")) process.exit(1);
fs.rmSync(scope ? ".build/chain/"+scope : ".build/chain", {recursive:true,force:true});
for (const [file, contracts] of Object.entries(result.contracts)) {
  if (!file.startsWith("chain/")) continue;
  for (const [name, c] of Object.entries(contracts)) {
    fs.mkdirSync(".build/" + file, {recursive:true});
    fs.writeFileSync(".build/" + file + "/" + name + ".json",
      JSON.stringify({abi:c.abi, bytecode:"0x"+c.evm.bytecode.object},null,2));
  }
}
console.log("编译完成。" + files.length + " 个项目源文件，solc " + solc.version());
