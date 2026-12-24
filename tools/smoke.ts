import { checkLoopback } from "../testing/loopback.ts";
console.log("仅检查 HTTP 接口和样例数据。未执行真实结算。");
console.log(await checkLoopback());
