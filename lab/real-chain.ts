import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  Contract, JsonRpcProvider, Wallet, getAddress, verifyTypedData,
} from "ethers";
import type {
  InterfaceAbi, JsonRpcApiProvider, TransactionReceipt, TransactionResponse,
} from "ethers";
import { closeTypes, domain } from "../protocol/typed.ts";
import type { Close, Manifest, SignedVoucher } from "../protocol/v1.ts";
import type { ChainOps, ProviderKey, TxOutcome } from "./types.ts";

export type LocalKeys = {
  user: string;
  session: string;
  providerA: string;
  providerB: string;
};

const erc20Abi = [
  "function balanceOf(address owner) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function decimals() view returns (uint8)",
];

type DynamicContract = Contract & { [key: string]: any };

function dynamic(contract: unknown): DynamicContract {
  return contract as DynamicContract;
}

export class RealChainOps implements ChainOps {
  readonly provider: JsonRpcApiProvider;
  readonly manifest: Manifest;
  readonly user: Wallet;
  readonly sessionSigner: Wallet;
  readonly providerASigner: Wallet;
  readonly providerBSigner: Wallet;
  readonly vault: Contract;
  readonly token: Contract;

  constructor(options: {
    cwd: string;
    rpcUrl?: string;
    provider?: JsonRpcApiProvider;
    manifest: Manifest;
    keys: LocalKeys;
  }) {
    this.manifest = options.manifest;
    if (options.provider) {
      this.provider = options.provider;
    } else {
      if (!options.rpcUrl) throw new Error("RealChainOps 需要 rpcUrl 或 provider");
      this.provider = new JsonRpcProvider(
        options.rpcUrl,
        Number(options.manifest.chainId),
        { cacheTimeout: -1 },
      );
    }
    this.user = new Wallet(options.keys.user, this.provider);
    this.sessionSigner = new Wallet(options.keys.session, this.provider);
    this.providerASigner = new Wallet(options.keys.providerA, this.provider);
    this.providerBSigner = new Wallet(options.keys.providerB, this.provider);

    const artifactPath = join(
      options.cwd, ".build", "chain", "ApiVault.sol", "ApiVault.json",
    );
    const artifact = JSON.parse(readFileSync(artifactPath, "utf8")) as { abi: InterfaceAbi };
    this.vault = new Contract(this.manifest.vault, artifact.abi, this.provider);
    this.token = new Contract(this.manifest.token, erc20Abi, this.provider);
  }

  async getChainId(): Promise<string> {
    return (await this.provider.getNetwork()).chainId.toString();
  }

  async getCode(address: string): Promise<string> {
    return this.provider.getCode(address);
  }

  async latestBlockNumber(): Promise<string> {
    return String(await this.provider.getBlockNumber());
  }

  async approveAndOpen(amount: string): Promise<{ approve: TxOutcome; open: TxOutcome }> {
    const approveTx = await dynamic(this.token.connect(this.user)).approve(this.manifest.vault, amount);
    const approve = await this.waitTransaction(approveTx);
    const openTx = await dynamic(this.vault.connect(this.user)).open(amount, this.manifest.session);
    const open = await this.waitTransaction(openTx);
    return { approve, open };
  }

  async snapshot(user: string) {
    const value = await dynamic(this.vault).getAccountSnapshot(user);
    const phase = ["EMPTY", "ACTIVE", "FROZEN", "CLOSED"][Number(value[3])] as
      "EMPTY" | "ACTIVE" | "FROZEN" | "CLOSED";
    return {
      user,
      blockNumber: value[0].toString(),
      epoch: value[1].toString(),
      session: value[2].toString(),
      phase,
      deadline: value[4].toString(),
      balance: value[5].toString(),
      settledA: value[6].toString(),
      settledB: value[7].toString(),
    };
  }

  async tokenBalance(address: string): Promise<string> {
    return (await dynamic(this.token).balanceOf(address)).toString();
  }

  async vaultTokenBalance(): Promise<string> {
    return this.tokenBalance(this.manifest.vault);
  }

  async settle(providerKey: ProviderKey, ticket: SignedVoucher): Promise<TxOutcome> {
    const tx = await dynamic(this.vault.connect(this.wallet(providerKey))).settle(ticket);
    return this.waitTransaction(tx);
  }

  async broadcastSettle(providerKey: ProviderKey, ticket: SignedVoucher): Promise<{ hash: string }> {
    const tx = await dynamic(this.vault.connect(this.wallet(providerKey))).settle(ticket);
    return { hash: tx.hash };
  }

  async receipt(hash: string): Promise<TxOutcome | null> {
    const receipt = await this.provider.getTransactionReceipt(hash);
    return receipt ? this.outcomeFromReceipt(receipt) : null;
  }

  async transactionPending(hash: string): Promise<boolean> {
    const tx = await this.provider.getTransaction(hash);
    return tx !== null && tx.blockNumber === null;
  }

  async waitReceipt(hash: string, timeoutMs = 60000): Promise<TxOutcome> {
    const receipt = await this.provider.waitForTransaction(hash, 1, timeoutMs);
    if (!receipt) throw new Error("等待交易回执超时：" + hash);
    return this.outcomeFromReceipt(receipt);
  }

  async freeze(): Promise<TxOutcome> {
    const tx = await dynamic(this.vault.connect(this.user)).freeze();
    return this.waitTransaction(tx);
  }

  async withdraw(): Promise<TxOutcome> {
    const tx = await dynamic(this.vault.connect(this.user)).withdraw();
    return this.waitTransaction(tx);
  }

  async cooperativeExit(
    list: Close, sigA: string, sigB: string, unpaid: SignedVoucher[],
  ): Promise<TxOutcome> {
    const tx = await dynamic(this.vault.connect(this.user))
      .cooperativeExit(list, sigA, sigB, unpaid);
    return this.waitTransaction(tx);
  }

  async setAutomine(enabled: boolean): Promise<void> {
    await this.provider.send("evm_setAutomine", [enabled]);
  }

  async mine(): Promise<void> {
    await this.provider.send("evm_mine", []);
  }

  async latestTimestamp(): Promise<string> {
    const block = await this.provider.getBlock("latest");
    if (!block) throw new Error("读取不到最新区块");
    return String(block.timestamp);
  }

  async advanceTo(timestamp: string): Promise<void> {
    const target = Number(BigInt(timestamp));
    const latest = await this.provider.getBlock("latest");
    if (!latest) throw new Error("读取不到最新区块");
    if (target <= latest.timestamp) {
      throw new Error("目标时间必须晚于当前区块时间");
    }
    await this.provider.send("evm_setNextBlockTimestamp", [target]);
    await this.provider.send("evm_mine", []);
  }

  async verifyClose(list: Close, sigA: string, sigB: string) {
    const verify = (signature: string, expected: string): boolean => {
      try {
        const signer = verifyTypedData(domain(this.manifest), closeTypes, list, signature);
        return sameAddress(signer, expected);
      } catch {
        return false;
      }
    };
    const sigAValid = verify(sigA, this.manifest.providerA);
    const sigBValid = verify(sigB, this.manifest.providerB);
    return { sigAValid, sigBValid, sameDigest: sigAValid && sigBValid };
  }

  destroy(): void {
    this.provider.destroy();
  }

  private wallet(key: ProviderKey): Wallet {
    return key === "A" ? this.providerASigner : this.providerBSigner;
  }

  private async waitTransaction(tx: TransactionResponse): Promise<TxOutcome> {
    const receipt = await tx.wait();
    if (!receipt) throw new Error("交易没有回执：" + tx.hash);
    return this.outcomeFromReceipt(receipt);
  }

  private async outcomeFromReceipt(receipt: TransactionReceipt): Promise<TxOutcome> {
    const block = await receipt.getBlock();
    return {
      hash: receipt.hash,
      blockNumber: String(receipt.blockNumber),
      blockTimestamp: String(block.timestamp),
      status: receipt.status === 1 ? "success" : "reverted",
      gasUsed: receipt.gasUsed.toString(),
    };
  }
}

function sameAddress(left: string, right: string): boolean {
  try {
    return getAddress(left).toLowerCase() === getAddress(right).toLowerCase();
  } catch {
    return false;
  }
}
