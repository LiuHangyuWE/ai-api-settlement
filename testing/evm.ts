import { readFileSync } from "node:fs";
import { BrowserProvider, ContractFactory } from "ethers";
import type { InterfaceAbi, Signer, Eip1193Provider } from "ethers";
import { network } from "hardhat";

export function artifact(relativeSol:string, name:string) {
  return JSON.parse(readFileSync(".build/chain/"+relativeSol+"/"+name+".json","utf8")) as {
    abi:InterfaceAbi; bytecode:string;
  };
}
export async function deploy(signer:Signer, source:string, name:string, args:unknown[]=[]) {
  const {abi,bytecode} = artifact(source,name);
  const instance = await new ContractFactory(abi,bytecode,signer).deploy(...args);
  await instance.waitForDeployment();
  return instance;
}
// 每次返回一条进程内独立链，与 8545 节点无关。用完需在 finally 中 await close()。
export async function isolatedChain() {
  const connection = await network.connect();
  const rpc = new BrowserProvider(connection.provider as Eip1193Provider,undefined,{cacheTimeout:-1});
  return {
    rpc, helpers:connection.networkHelpers,
    async close() { rpc.destroy(); await connection.close(); }
  };
}
