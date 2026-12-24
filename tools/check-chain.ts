import { JsonRpcProvider } from "ethers";
const rpc = new JsonRpcProvider("http://127.0.0.1:8545",undefined,{batchMaxCount:1});
try {
  const network = await rpc.getNetwork();
  if (network.chainId!==31337n) throw new Error("本机 8545 的 chainId 不是 31337");
  console.log("本地链可用，chainId =",network.chainId.toString(),"最新区块 =",await rpc.getBlockNumber());
} finally {
  rpc.destroy();
}
