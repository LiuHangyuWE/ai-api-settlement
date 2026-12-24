import type { Signer } from "ethers";

// v1 跨模块边界。HTTP 与持久化的无符号整数一律用十进制字符串。
export type UInt = string;
export type Address = string;
export type Manifest = {
  runId: string; chainId: UInt; token: Address; vault: Address; startBlock: UInt;
  user: Address; session: Address; providerA: Address; providerB: Address;
};
export type Phase = "EMPTY" | "ACTIVE" | "FROZEN" | "CLOSED";
export type Snapshot = {
  user: Address; blockNumber: UInt; epoch: UInt; session: Address; phase: Phase;
  deadline: UInt; balance: UInt; settledA: UInt; settledB: UInt;
};
export type Voucher = {
  user: Address; provider: Address; epoch: UInt; nonce: UInt; cumulativeAmount: UInt;
};
export type SignedVoucher = { voucher: Voucher; signature: string };
export type Close = {
  user: Address; epoch: UInt; providerA: Address; totalA: UInt; providerB: Address; totalB: UInt;
};

export type Reservation = {requestId:string; user:Address; epoch:UInt; provider:Address; limit:UInt};
export type Confirmation = {fee:UInt; ticket:SignedVoucher};
export type Refusal = {reason:"DECLINED" | "TIMEOUT"};
export type Receipt =
  | {requestId:string; status:"RESERVED" | "AWAITING_SIGNATURE" | "EXPIRED"; digest:null}
  | {requestId:string; status:"CONFIRMED"; digest:string};

export type Account = Snapshot & {
  runId:string; registeredA:UInt; registeredB:UInt; reserved:UInt; available:UInt|null;
  gate:"OPEN" | "PAUSED" | "CLOSING" | "FROZEN" | "CLOSED" | "UNAVAILABLE";
};
export type Preparation =
  | {status:"WAITING"; pendingIds:string[]}
  | {status:"READY"; list:Close};

export interface Gateway {
  reserve(input:Reservation): Promise<Receipt>;
  confirm(id:string, input:Confirmation): Promise<Receipt>;
  lookup(id:string): Promise<Receipt>;
  refuse(id:string, input:Refusal): Promise<Receipt>;
  account(user:Address): Promise<Account>;
  prepareClose(user:Address, epoch:UInt): Promise<Preparation>;
}

// C 在自己的进程把只读链适配器接到这里。单测可注入连贯、乱序或失败的快照。
export type SnapshotReader = (user:Address) => Promise<Snapshot>;

// D 在实验台进程内实现。E 传入只需签名能力的对象，HTTP 请求中无私钥。
export type ActorDeps = {
  manifest:Manifest; epoch:UInt; gateway:Gateway; dataDir:string;
  session:Pick<Signer,"signTypedData">;
  providers:{A:Pick<Signer,"signTypedData">; B:Pick<Signer,"signTypedData">};
};
export type Call = {
  request:Reservation; units:UInt; unitPrice:UInt; mode?:"SIGN"|"DECLINE"|"DROP_REPLY";
};
export type Usage = {
  requestId:string; units:UInt; unitPrice:UInt; fee:UInt;
  state:"ACCEPTED" | "UNSIGNED" | "VERIFYING";
};
export interface Actors {
  invoke(input:Call):Promise<Usage>;
  recover(requestId:string):Promise<Usage>;
  latest(provider:Address):Promise<SignedVoucher|null>;
  signClose(list:Close):Promise<{sigA:string; sigB:string}>;
  history(provider:Address):Promise<Usage[]>;
}
export type CreateActors = (deps:ActorDeps) => Promise<Actors>;
