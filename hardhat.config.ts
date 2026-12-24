import { defineConfig } from "hardhat/config";
import networkHelpers from "@nomicfoundation/hardhat-network-helpers";

// 本地链和独立测试网络由 Hardhat 提供。编译走 tools/compile.mjs 中的本地 solc。
export default defineConfig({
  plugins: [networkHelpers],
  solidity: "0.8.30",
});
