# E 自测记录（fixture）

本目录记录 `lab/` 编排与自测的本地运行结果。所有用例都使用进程内替身，模式为 `fixture`，不移动真实代币，不写入正式 `runs/` 目录。

## 环境

- Node.js v24.24.0
- npm 11.21.3
- 仓库基线提交：`0ebdc3e`（同步远程最新 `main`）+ 本分支 `lab/` 改动

## 命令与结果

```sh
npm test -- E
npm run check
npm run smoke
```

| 命令 | 结果 |
|---|---|
| `npm test -- E` | **13 pass, 0 fail**：E 基线 1 条 + BASIC 检查 2 条 + 入口失败路径 1 条 + 六个场景 6 条 + 异常检查 2 条 + 状态服务 1 条 |
| `npm run check` | **17 pass, 0 fail**，`tsc --noEmit` 通过，solc 0.8.30 编译 6 个源文件 |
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

## 尚未验证

A 的 `chain/core/deploy.ts`、C 的 `gateway/main.ts`、D 的 `actors/index.ts` 和 A/B 组合合约尚未在本分支合并。因此：

- `node lab/run.ts <caseId> <runId>` 目前会在缺失入口处写出失败原因、保持 `actual`/`passed` 为 `null` 并返回非 0；
- 六个场景目前只有 `fixture` 结果，`integrated` 系统验收需在 A 至 D 合并后的同一提交上补跑；
- `fixture` 通过不能替代真实链上代币、SQLite 网关和独立票据库的联调结果。
