import {readFileSync} from "node:fs";
import type {Manifest,Reservation,Snapshot,Account,SignedVoucher,Receipt,Close} from "../protocol/v1.ts";

type Sample = {
  manifest:Manifest; snapshot:Snapshot; reservation:Reservation;
  a45:SignedVoucher; a50:SignedVoucher; b15:SignedVoucher;
  confirmed:Receipt; account:Account; close:{list:Close;sigA:string;sigB:string};
};
// 每次返回一份副本。公开样例没有私钥，签名域也不属于实际部署。
export function sample():Sample {
  return JSON.parse(readFileSync(new URL("./v1.json",import.meta.url),"utf8")) as Sample;
}
