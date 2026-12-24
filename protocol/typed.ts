import { TypedDataEncoder } from "ethers";
import type { Manifest, Voucher, UInt } from "./v1.ts";

export const voucherTypes = { Voucher: [
  {name:"user",type:"address"}, {name:"provider",type:"address"},
  {name:"epoch",type:"uint256"}, {name:"nonce",type:"uint256"},
  {name:"cumulativeAmount",type:"uint256"}
]};
export const closeTypes = { Close: [
  {name:"user",type:"address"}, {name:"epoch",type:"uint256"},
  {name:"providerA",type:"address"}, {name:"totalA",type:"uint256"},
  {name:"providerB",type:"address"}, {name:"totalB",type:"uint256"}
]};
export function domain(m:Pick<Manifest,"chainId"|"vault">) {
  return {name:"ApiVault", version:"1", chainId:BigInt(m.chainId), verifyingContract:m.vault};
}
export function voucherDigest(m:Manifest, v:Voucher) {
  return TypedDataEncoder.hash(domain(m),voucherTypes,v);
}
export function uint(text:UInt):bigint {
  if (typeof text !== "string" || !/^(0|[1-9][0-9]*)$/.test(text) || text.length>78)
    throw new TypeError("expected canonical uint256 string");
  const n = BigInt(text);
  if (n >= 2n**256n) throw new RangeError("uint256 overflow");
  return n;
}
