# D 模块自测记录

- 日期：2026-12-25（Asia/Shanghai）
- 分支：`d/actors`，代码状态 `f112005`（本记录随后单独提交）
- 环境：Windows，Node.js `v24.22.2`，npm `11.19.1`；从仓库根目录运行
- 范围：**模块自测**。网关使用 `actors/test/support.ts` 的内存网关，钱包和 SQLite 均为测试临时对象；不读取真实 `runs/`，不读取同伴数据库。
- 结论：以下均为 fixture 证据，不是 C/E/A 真实模块联调或链上结算证据。

## 实际运行

```text
> ai-api-settlement@0.1.0 types
> tsc --noEmit
exit 0

> ai-api-settlement@0.1.0 test
> node tools/test.mjs D
tests 34, pass 34, fail 0, duration_ms 18398.8051
1,000 sequential invokes: 11626 ms
exit 0

> ai-api-settlement@0.1.0 check
> npm run types && npm test
编译完成。6 个项目源文件，solc 0.8.30+commit.73712a01.Emscripten.clang
tests 38, pass 38, fail 0, duration_ms 20079.7403
exit 0

> ai-api-settlement@0.1.0 smoke
仅检查 HTTP 接口和样例数据。未执行真实结算。
{ requestId: 'v1-a-001', status: 'CONFIRMED', available: '5500' }
exit 0
```

完整输出保存在本目录：

- [types-output.txt](types-output.txt)
- [d-test-output.txt](d-test-output.txt)
- [check-output.txt](check-output.txt)
- [smoke-output.txt](smoke-output.txt)

`npm run check` 的 38 项中，34 项是 D 的模块测试（含原仓库 D 基线），另外 4 项是仓库原有的 A、B、C、E 基线；A/B/C/E 业务尚未实现，不能把整仓 check 视为系统联调通过。

## 覆盖的 D 行为

- `limit=6000, units=45, unitPrice=100`：确认前 `latest=null`，收票后费用 4500、票号 1、累计 4500；
- `units=1, unitPrice=5` 连续 1,000 单：流水 1,000、最新票号 1000、累计 5000、一个已收票槽、零暂存；
- 连续累计、A/B 独立票夹、同号幂等与改参数冲突、两商家并发、同账户对串行、上限与异常记录；
- `DECLINE`/拒签通知中断/补签；`DROP_REPLY`、确认超时、确认已落账但丢回复、摘要不符、冻结竞态、离线重开、崩溃残留修复；
- A 5000 + B 1500 的两份 `Close`、未消费方签 0、金额/轮次/商家顺序错误、有 pending 或 UNSIGNED 时拒签清单、错误签名者不返回单签；
- EIP-712 域/会话绑定、错误 session signer、篡改暂存票，以及同 `dataDir` 换 session 进入新 epoch。

## 尚未验证

- C 的真实 HTTP 网关、E 的实验台和 A 的真实金库在本分支/当前合并版本中尚未实现；
- 因此 **S2、X1、X3、X7** 以及实际 `settle`、篡改票链上拒付、S4 清单提交仍需真实模块可用后联调；当前没有 `integrated` 证据；
- `npm run smoke` 只是原仓库的接口回放，不移动代币，不代表 D 与真实网关已连通。
