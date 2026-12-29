# E 自测记录（fixture）

本目录记录 `lab/` 编排与自测的本地运行结果。所有用例都使用进程内替身，模式为 `fixture`，不移动真实代币，不写入正式 `runs/` 目录。

## 环境

- Node.js v24.24.0
- npm 11.21.3
- 仓库基线提交：`41c0067`（已同步远程最新 `main`，含 A/B/C 与前端）+ 本分支 `lab/` 改动

## 命令与结果

```sh
npm test -- E
npm run check
npm run smoke
```

| 命令 | 结果 |
|---|---|
| `npm test -- E` | **29 pass, 0 fail**：含 E 基线、BASIC、证据/入口/轮询/进程清理、六个场景、异常注入回归、状态服务和进程内链 RealChainOps 验证 |
| `npm run check` | **76 pass, 0 fail**，`tsc --noEmit` 通过，solc 0.8.30 编译 8 个源文件 |
| `npm run smoke` | 退出码 0，返回 `{ requestId: 'v1-a-001', status: 'CONFIRMED', available: '5500' }` |

完整输出：

- [e-test-output.txt](e-test-output.txt)
- [check-output.txt](check-output.txt)
- [smoke-output.txt](smoke-output.txt)

## 已验证的 E 职责

- `lab/run.ts <caseId> <runId>` 入口、参数校验、失败返回非 0。
- 六个场景的编排：BASIC、S1、S2、S3、S4A、S4B。
- BASIC 可替换输入检查：实收额从 4500 改为 4499 时失败，并指出 `providerAReceived` 字段。
- S4B 停机后 3001 不可达、提前提款拒绝、窗口内交票、到期提款；网关离线时 `available` 为 `null`，不复用旧额度。
- 证据字段写入 `runs/<runId>/evidence/result.json`，包含 inputs、steps、expected、actual、passed、evidence、error。
- 缺少 A/C/D 入口时，入口写出失败原因、保持 `actual`/`passed` 为 `null` 并返回未通过。
- 旧回执、缺失证据、伪报可接额度和网关未停掉的情况不会被判为通过。
- PR 意见回归：证据目录延迟创建、A 部署前 runDir 不存在；BASIC 等待网关同步并校验余额/水位/登记回执；S2 校验 1000 条流水唯一性、状态、用量/单价/费用且无暂存；S3 保存首笔后完整账户与重交后快照；轮询 AbortSignal 取消；进程等待定时器清理；进程内链时间边界；RealChainOps 损坏签名返回 false；FakeWorld 校验清单签名。
- 在 DSH 沙箱中运行全量检查时，需要把 `TEMP`/`TMP` 指向工作区可写目录，避免 A/C 测试的系统临时目录 `EPERM`；普通本机终端无需该设置。

## 尚未验证

A/B/C 入口与组合合约已在远程 `main` 合并，D 的 `actors/index.ts` 仍未合并。因此：

- `node lab/run.ts <caseId> <runId>` 目前在缺失 `actors/index.ts` 时写出失败原因、保持 `actual`/`passed` 为 `null` 并返回非 0；
- 六个场景目前仍只有 `fixture` 结果和 `RealChainOps` 的进程内链验证，`integrated` 系统验收需在 D 合并后的同一提交上补跑；
- `fixture` 通过不能替代真实链上代币、SQLite 网关和独立票据库的联调结果。
