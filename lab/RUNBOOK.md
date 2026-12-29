# E 实验台运行说明

本目录的代码把 A 的部署入口、C 的网关、D 的客户端/服务商模块和本地链接成一次实验。源码按 [E 的实现计划](README.md) 只改 `lab/`。

## 1. 环境

使用 Node.js 24.x、npm 11.x，在仓库根目录执行：

```sh
npm ci
npm test -- E
npm run check
npm run smoke
```

`npm test -- E` 的用例全部是 `fixture`：注入进程内链、网关、客户端和商家替身，不使用正式 `runs/` 目录，也不移动真实代币。它用于验证六个场景的编排、额度计算、证据字段和异常拒绝。

## 2. 真实联调

真实用例要求下面四个入口已经在同一提交上可用：

- `chain/core/deploy.ts`
- `gateway/main.ts`
- `actors/index.ts`
- 组合合约 `ApiVault`（A 的 `VaultCore` 与 B 的 `VaultExit` 都已实现）

先在独立终端启动本地链并保持运行：

```sh
npm run chain
```

再在另一个终端执行一条用例：

```sh
node lab/run.ts BASIC <runId>
node lab/run.ts S1 <runId>
node lab/run.ts S2 <runId>
node lab/run.ts S3 <runId>
node lab/run.ts S4A <runId>
node lab/run.ts S4B <runId>
```

`<runId>` 只能使用英文字母、数字、下划线、短横线，长度 1～64。每个场景使用一个全新的 `runId`；已存在的 `runs/<runId>/` 会被拒绝覆盖。

`node lab/run.ts` 的流程是：

1. 校验 8545 的链 ID 为 31337；E 不会停止未知进程。
2. 编译合约并执行 `node chain/core/deploy.ts <runId>`。
3. 读取 `runs/<runId>/deployment.json` 和临时钱包，核对链 ID、代码地址和轮次。
4. 用主钱包授权并开通 100。
5. 启动 `node gateway/main.ts <runId>`，等待 3001 的账户快照与部署匹配。
6. 导入 `actors/index.ts` 的 `createActors`，按注入的签名能力调用 D。
7. 执行指定的一个场景，写入 `runs/<runId>/evidence/result.json` 和场景证据文件。
8. 在 `finally` 中恢复自动出块、停止 E 自己启动的网关并关闭资源。

运行期间实验台在 `127.0.0.1:3000` 提供只读查询：`GET /` 或 `/status` 返回当前阶段，`GET /result` 在结果生成后返回 `result.json` 的内容。3000 或 3001 被占用时直接失败，不会猜测或终止占用者。

## 3. 六个用例的核对点

| 用例 | 核对点 | 主要证据 |
|---|---|---|
| BASIC | 入金 100，A 预留 60，花 45 后签票、登记、兑付；余额 55、A 水位 45、可接单 55 | `basic-usage.json`、`basic-receipts.json`、前后快照、账户 |
| S1 | 两个 6000 并发预留只有一个成功；先可用 40，确认后 55；只让获准方花费 45 | `s1-reservations.json`、两次账户、兑付回执 |
| S2 | 1,000 次各 5 的流水；只交最后一张 5000 的票；篡改金额/收款方和重交旧票都拒绝 | `s2-history.json`、`s2-tamper.json`、`s2-receipts.json` |
| S3 | 暂停自动出块，广播 45 后确认回执为空；同时登记 50；确认前后可接单都是 50；再结 5，重交旧票不增加 | `s3-pending.json`、两张回执、前后快照 |
| S4A | A 先收 50，B 持 15 的票；停单、核账、两家签同一清单、主钱包一笔交易清退；最终 50+15+35=100 | `s4-prep.json`、`s4a-close.json`、`s4a-receipt.json` |
| S4B | 同一初始状态停网关且 3001 不可达；主钱包冻结，提前提款失败；B 窗口内收 15；到期用户取回 35 | `s4b-offline.json`、`s4b-freeze.json`、`s4b-early-withdraw.json`、`s4b-receipts.json` |

`result.json` 固定包含 `caseId/runId/revision/mode/inputs/steps/expected/actual/passed/evidence/error`。未执行项保留 `actual:null`、`passed:null`；场景已经开始但运行中失败时 `passed:false`，`actual` 记录 `failedDuringScenario` 和失败原因；已执行但金额或状态不符时 `passed:false`，并写明首个不符字段路径。

证据目录在首次写证据时才创建，A 的部署脚本启动前不会出现 `runs/<runId>/`；运行失败时仍会写入最终 `result.json`。网关等待可被 `AbortSignal` 取消，子进程退出后不保留后台定时器。

## 4. 当前验证边界

本分支已同步包含 A/B/C 入口和组合合约的最新 `main`，但 D 的 `actors/index.ts` 仍未合并。缺少 D 入口时，`node lab/run.ts` 会写出失败原因、保持 `actual`/`passed` 为 `null` 并以非 0 退出，不会伪造 `integrated` 结果。六个场景的 `fixture` 结果和 `RealChainOps` 的进程内链验证只覆盖 E 的编排、断言与链适配；系统验收仍需在 D 合并后的同一提交上逐项补跑。
