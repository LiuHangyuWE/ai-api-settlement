import { FetchRequest, Interface, JsonRpcProvider, Network, isHexString } from "ethers";
import { uint } from "../protocol/typed.ts";
import type { Manifest, Phase, SnapshotReader } from "../protocol/v1.ts";

// Read-only ABI subset matching chain/shared/Types.sol so the gateway runs
// independently without relying on local contract build artifacts.
const vaultInterface = new Interface([
  "function getAccountSnapshot(address user) view returns (" +
    "tuple(uint256 blockNumber, uint256 epoch, address session, uint8 phase, " +
    "uint256 deadline, uint256 balance, uint256 settledA, uint256 settledB))",
]);

const PHASES: readonly Phase[] = ["EMPTY", "ACTIVE", "FROZEN", "CLOSED"];

export type VaultReader = {
  verifyDeployment(): Promise<void>;
  readSnapshot: SnapshotReader;
  close(): void;
};

export function createVaultReader(
  manifest: Manifest,
  url = "http://127.0.0.1:8545",
): VaultReader {
  const request = new FetchRequest(url);
  request.timeout = 2500;
  request.setThrottleParams({ maxAttempts: 1 });
  const expectedChain = uint(manifest.chainId);

  // Disable background network detection retries; verify eth_chainId on every query.
  const rpc = new JsonRpcProvider(request, new Network("local", expectedChain), {
    staticNetwork: true,
    batchMaxCount: 1,
    cacheTimeout: -1,
  });

  async function checkChain(): Promise<void> {
    const id: unknown = await rpc.send("eth_chainId", []);
    if (typeof id !== "string" || !/^0x[\da-f]+$/i.test(id) || BigInt(id) !== expectedChain) {
      throw new Error("RPC chain ID mismatch");
    }
  }

  async function verifyDeployment(): Promise<void> {
    await checkChain();
    for (const field of ["token", "vault"] as const) {
      const code: unknown = await rpc.getCode(manifest[field]);
      if (code === "0x" || !isHexString(code, true)) {
        throw new Error(`No contract code at deployment ${field}`);
      }
    }
  }

  const readSnapshot: SnapshotReader = async (user) => {
    try {
      const normalizedUser = user.toLowerCase();
      const data = vaultInterface.encodeFunctionData("getAccountSnapshot", [normalizedUser]);
      const [, raw] = await Promise.all([
        checkChain(),
        rpc.call({ to: manifest.vault, data }),
      ]);
      // Decode all account snapshot fields from a single atomic eth_call.
      const [row] = vaultInterface.decodeFunctionResult("getAccountSnapshot", raw);
      const phase = PHASES[Number(row.phase)];
      if (!phase) {
        throw new Error("Unknown vault phase");
      }
      return {
        user: normalizedUser,
        blockNumber: row.blockNumber.toString(),
        epoch: row.epoch.toString(),
        session: row.session.toLowerCase(),
        phase,
        deadline: row.deadline.toString(),
        balance: row.balance.toString(),
        settledA: row.settledA.toString(),
        settledB: row.settledB.toString(),
      };
    } catch {
      // Do not expose internal RPC URLs or raw provider errors to HTTP clients.
      throw new Error("无法核实金库快照");
    }
  };

  return {
    verifyDeployment,
    readSnapshot,
    close: () => rpc.destroy(),
  };
}
