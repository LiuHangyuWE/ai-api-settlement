# D 模块自测记录

- 日期：2026-12-28（Asia/Shanghai）
- 分支 `d/actors` 的可复跑提交为 `dbad130`。上游基线 `7117893` 已含 B、C，A 的 `VaultCore.sol` 仍会抛出 `CorePending`。
- 环境：Windows，Node.js `v24.22.3`，npm `11.20.0`，原锁文件；从仓库根目录运行
- 范围：**D 模块自测与仓库现有自动测试**。D 的网关仍使用 `actors/test/support.ts` 的内存网关，钱包和 SQLite 均为测试临时对象；不读取真实 `runs/`，不读取同伴数据库。
- 结论：以下均为测试证据，不是 D 与真实 A/C/E 的端到端联调或链上兑付证据。

## 实际运行

```text
> ai-api-settlement@0.1.0 types
> tsc --noEmit
exit 0

> ai-api-settlement@0.1.0 test
> node tools/test.mjs D
tests 51, pass 51, fail 0, duration_ms 19907.7013
1,000 sequential invokes: 10578 ms
exit 0

> ai-api-settlement@0.1.0 check
> npm run types && npm test
编译完成。6 个项目源文件，solc 0.8.30+commit.73712a01.Emscripten.clang
tests 91, pass 91, fail 0, duration_ms 33286.5341
exit 0

> ai-api-settlement@0.1.0 smoke
> node tools/smoke.ts
仅检查 HTTP 接口和样例数据。未执行真实结算。
{ requestId: 'v1-a-001', status: 'CONFIRMED', available: '5500' }
exit 0
```

完整输出保存在本目录：

- [types-output.txt](types-output.txt)
- [d-test-output.txt](d-test-output.txt)
- [check-output.txt](check-output.txt)
- [smoke-output.txt](smoke-output.txt)

`npm run check` 的 91 项中，51 项是 D 的模块测试（含原仓库 D 基线和复审回归），其余 40 项是 A/B/C/E 的现有自动测试。整仓测试通过只说明当前仓库测试套件通过；C 的测试使用注入式链快照和临时账本，不等于 D 经真实 HTTP 网关与 E 实验台、链上金库完成了端到端结算。

## 覆盖的 D 行为

- `limit=6000, units=45, unitPrice=100`：确认前 `latest=null`，收票后费用 4500、票号 1、累计 4500；
- `units=1, unitPrice=5` 连续 1,000 单：流水 1,000、最新票号 1000、累计 5000、一个已收票槽、零暂存；
- 连续累计、A/B 独立票夹、同号幂等与改参数冲突、两商家并发、同账户对串行、上限与异常记录；
- `DECLINE`/拒签通知中断/补签；`DROP_REPLY`、确认超时、确认已落账但丢回复、摘要不符、冻结竞态、离线重开、崩溃残留修复；
- 冻结后旧 `RESERVED` 不触发首次交付/签票；不确定预留只用完整参数重试 `reserve` 核对；超限同号同参数幂等、改参数冲突；
- 签名超时持久化 `TIMEOUT` 待通知原因并暂停新单，通知中断可跨重开恢复，补签和登记各一次；`DECLINE` 首插即 `REFUSING`，旧残留也先补拒签通知；
- 恢复前用正整数用量和单价重算费用并核对首次交付上限/记录，篡改流水时保留旧票并报 `INTEGRITY`；`DROP_REPLY` 忽略坏的成功响应摘要，正常 `SIGN` 和恢复查询仍拒收错摘要；
- 重复 `invoke` 在 `REFUSING` 时持续报 `UNVERIFIABLE`，在 `ANOMALY/EXPIRED` 终态保持明确错误，不重复通知、签票或确认；已确认 `DECLINED` 后补签超时不会改发 `TIMEOUT` 原因；
- `usage_log.request_id` 非空；旧 v1 库迁移保留数据并把审计时间转换为十进制秒；
- A 5000 + B 1500 的两份 `Close`、未消费方签 0、金额/轮次/商家顺序错误、有 pending 或 UNSIGNED 时拒签清单、错误签名者不返回单签；
- EIP-712 域/会话绑定、错误 session signer、篡改暂存票，以及同 `dataDir` 换 session 进入新 epoch。

## 尚未验证

- 本记录没有执行 D 与真实 C 网关、E 实验台和链上金库的端到端联调；
- 因此 **S2、X1、X3、X7** 的真实跨模块流程、实际 `settle`、篡改票链上拒付和 S4 清单提交仍需端到端取证；当前没有 `integrated` 证据；
- `npm run smoke` 只是原仓库的 HTTP 接口回放，不移动代币，不代表 D 与真实网关或链上结算已连通。
