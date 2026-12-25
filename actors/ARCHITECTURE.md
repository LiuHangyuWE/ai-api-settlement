# D 模块实现说明：客户端与两家服务商

本文记录 `actors/` 的实际结构与恢复规则，便于 C、E 联调及后续复核。它不是最终系统报告；正式设计报告在本组定版后统一编写。

## 1. 全项目架构

```mermaid
flowchart TB
  subgraph HOST["本机 · 仅监听 127.0.0.1"]
    subgraph LAB["E 实验台进程 :3000"]
      ORCH["lab/run.ts<br/>编排 · 断言 · 证据"]
      subgraph ACT["D actors/ · 与 E 同进程导入"]
        FACADE["createActors 门面"]
        CLIENT["用户客户端角色"]
        PA["商家 A 角色"]
        PB["商家 B 角色"]
        FACADE --> CLIENT
        FACADE --> PA
        FACADE --> PB
      end
    end

    subgraph GW["C 网关进程 :3001"]
      API["Fastify<br/>protocol/http.ts"]
      LEDGER[("额度 / 预留 / 登记<br/>gateway/ledger.sqlite")]
      API --> LEDGER
    end

    subgraph CHAIN["本地 Hardhat 链 :8545"]
      VAULT["ApiVault<br/>VaultCore（A）+ VaultExit（B）"]
      TOKEN["TestToken"]
      VAULT <-->|"ERC-20 存取 / 退款"| TOKEN
    end
  end

  ORCH -->|"createActors · invoke · recover · latest · history · signClose"| FACADE
  ORCH -->|"运行部署脚本；主钱包 / 商家钱包直发交易"| VAULT
  ORCH -->|"prepareClose 等"| API
  FACADE -->|"Gateway 接口（HTTP JSON）"| API
  API -->|"只读 getAccountSnapshot"| VAULT

  DEP["runs/<runId>/deployment.json"] -.-> ORCH
  DEP -.-> API
  KEYS["runs/<runId>/keys.local.json"] -.->|"仅 E 读取，构造签名者"| ORCH
  FACADE -.-> DDB[("actors/client.sqlite<br/>actors/A.sqlite<br/>actors/B.sqlite")]
  ORCH -.-> EVID[("runs/<runId>/evidence/")]
```

运行单元只有三个：E 的实验台进程（导入 D）、C 的网关进程、本地 Hardhat 节点。组员 A 的 `VaultCore` 与 B 的 `VaultExit` 合成一个 `ApiVault` 部署，B 不是独立进程。D 只通过注入的 `Gateway` 调用 C，不直连 RPC、不发交易、不读取 `deployment.json` 或 `keys.local.json`；E 传入 manifest 和签名者。账本与票据分别归 C、D 写入，互不读对方数据库。

## 2. D 模块内部结构

```mermaid
flowchart TB
  E["E：lab/run.ts"] -->|"createActors(deps)"| FACADE["actors/index.ts<br/>依赖校验 · 装配 · close()"]
  FACADE --> ORCH["orchestrator<br/>invoke / recover / signClose<br/>幂等 · requestId 锁 · 账户对锁"]
  ORCH --> CL["client<br/>last_nonce / cumulative / pending<br/>签票 · 补签 · 清账核对"]
  ORCH --> PA["Provider A<br/>交付 · 验票 · A 票夹"]
  ORCH --> PB["Provider B<br/>交付 · 验票 · B 票夹"]

  GW["deps.gateway<br/>httpGateway / fakeGateway"] -->|"reserve · confirm · lookup · refuse · account"| ORCH
  MAN["manifest · epoch · dataDir"] --> FACADE
  SESSION["deps.session<br/>只提供 signTypedData（Voucher）"] --> CL
  SA["deps.providers.A<br/>只提供 signTypedData（Close）"] --> PA
  SB["deps.providers.B<br/>只提供 signTypedData（Close）"] --> PB
  CRYPTO["validation + crypto<br/>地址 / uint / EIP-712 / digest"] -.-> CL
  CRYPTO -.-> PA
  CRYPTO -.-> PB

  CL --> CDB[("client.sqlite<br/>deployment · signing_state")]
  PA --> ADB[("A.sqlite<br/>deployment · usage_log<br/>ticket_slot · anomaly_log")]
  PB --> BDB[("B.sqlite<br/>deployment · usage_log<br/>ticket_slot · anomaly_log")]
```

实际文件：

| 文件 | 职责 |
|---|---|
| `index.ts` | 导出 `createActors`、`ActorHandle`、`ActorError`；校验依赖、装配、管理在途调用并释放 SQLite |
| `validation.ts` | manifest/轮次/请求/签名清单/地址/uint 校验、规范化与错误类型 |
| `crypto.ts` | EIP-712 签票/验票、摘要、两份 `Close` 签名与地址核对 |
| `store.ts` | 三个 SQLite 的建表、部署身份核对、usage/票槽/异常记录与短事务 |
| `orchestrator.ts` | 状态机、幂等、账户对锁、网关不确定性、恢复对账、`signClose` 核对 |
| `locks.ts` | 进程内 requestId 与账户对锁 |
| `test/support.ts` | 临时钱包、内存网关、临时库夹具与故障注入辅助 |
| `test/*.test.ts` | D 的业务、完整性、清账、持久化与千次累计测试 |
| `test/baseline.test.ts` | 仓库原有固定样例基线；保持不动 |

`createActors` 除 v1 的五个方法外，额外提供 `close(): Promise<void>`，等待在途调用后关闭三个数据库；不影响 `CreateActors`/`Actors` 类型。实验台不调用它也可以。一个 `dataDir` 约定只由一个 D 实例使用，锁是进程内锁，不提供跨进程租约。

## 3. 数据与身份

路径为 `dataDir/client.sqlite`、`dataDir/A.sqlite`、`dataDir/B.sqlite`，与 `docs/storage.md` 的 D 部分一致。

- 三个库各有一行 `deployment`：`run_id, chain_id, vault, schema_version`，另校验固定的 `user`、`provider_a`、`provider_b`；A/B 库另校验各自的 `provider`。
- `schema_version` 为整数 `1`。首次打开空库时建立 v1；已有库必须通过身份核对，否则报 `INTEGRITY`，不删除、不清空、不降级。
- 不把 `epoch`、`session` 作为跨轮固定身份：清退重开可以复用同一个 `dataDir`，换新轮次/新会话密钥；旧 epoch 的记录保留，但任何公开方法只看当前 `epoch`。
- `client.sqlite` 的 `signing_state` 主键为 `(user, epoch, provider)`；`pending_id/pending_ticket_json` 同时为空或同时有值。
- 每个商家的 `usage_log` 以 `request_id` 为主键；`state` 只取 `UNSIGNED / VERIFYING / ACCEPTED`。内部另有 `stage / mode / error_code`。
- 每个商家的 `ticket_slot` 以 `(user, epoch, provider)` 为主键；accepted 三元组、pending 三元组分别全空或全部有值。两张票都必须能对应到 `usage_log`。
- 内部 `anomaly_log` 只用于异常留档，不进入 `history` 的对外流水；`history` 每条只返回用量和状态，不复制整份签名。
- SQLite 使用 `node:sqlite` 自带驱动，独立连接，WAL，短 `BEGIN IMMEDIATE` 事务。事务内不 `await`，不假装跨库原子。

### 状态

| 内部 `stage` | 对外 `state` | 含义 | 自动后续 |
|---|---|---|---|
| `DELIVERED` | `VERIFYING` | 预留成功、首次 usage 已提交，尚无票 | 仅 `recover` 可续签 |
| `REFUSING` | `UNSIGNED` | 用户拒签，`refuse` 尚未确认 | `recover` 幂等补发拒签通知 |
| `UNSIGNED` | `UNSIGNED` | 已确认拒签，无票 | `recover` 在链上活跃期补签 |
| `TICKETED` | `VERIFYING` | 已签并暂存，尚未收妥；含丢回复、重试、确认未决 | `recover` 查询并按需原样重发 |
| `ACCEPTED` | `ACCEPTED` | 摘要一致的登记已收妥，本地票已替换 | 终态，可继续下一单/签清单 |
| `EXPIRED` | 保留 `VERIFYING` 或 `UNSIGNED` | 网关明确表示预留失效 | 终态，不再签/登记，阻止清账 |
| `ANOMALY` | 保留 `VERIFYING` 或 `UNSIGNED` | 摘要、票面、增量或签名等确定性冲突 | 终态，需人工核对，阻止继续和清账 |

`DROP_REPLY` 不是单独持久状态：`confirm` 已成功但故意不应用，`stage` 保持 `TICKETED`、返回 `VERIFYING`，旧 `accepted` 票不动。

### 不变量

1. `last_nonce / cumulative_amount` 是已签出进度：签出的票通过本地 EIP-712 验签并暂存后推进；存在 pending 时禁止为该 `(user, epoch, provider)` 再签新票。`latest` 只读 `ticket_slot.accepted_*`。
2. 每个 `requestId` 只交付一次，同一商家库只有一条 `usage_log`，同时不会出现在另一家库。重复同号同参数只返回已有 `Usage`；改参数或换商家是 `CONFLICT`。
3. 只有本地重新计算 `voucherDigest`、确认回执摘要、票面签名、用户/商家/轮次、nonce 与累计增量全部一致，才把暂存票换入 `accepted`。旧票在新票确认前一直保留。
4. `history` 只列当前轮的逐笔流水，顺序为首次交付顺序，不把历史票数组当流水。
5. `signClose` 要求当前轮两家所有 usage 都是 `ACCEPTED`、无 pending 票或 pending 签认、清单总额严格等于各自最后已收票累计额（无消费为 0）；否则不签任何一家。该检查纯本地，不访问网关。

## 4. 关键流程

### 4.1 `invoke`

1. 校验输入、费用（`units × unitPrice`）与上限。超上限在预留前拒绝，写 `anomaly_log` 的 `OVER_LIMIT`，不占额、不交付、不签票。
2. 以 `requestId` 和商家对加锁。先查本地幂等记录与未决状态：已有同号同参数返回旧 `Usage`；改参数/换商家 `CONFLICT`；同商家有未决流水或 pending 则 `PAIR_PENDING`；不同商家之间不自行复制 C 的暂停策略。
3. `gateway.reserve`。仅 `RESERVED` 才交付；预留失败不写交付流水。结果不明时先 `lookup`，确认未预留再作有界重试；仍不明则抛错且不交付。
4. `reserve` 成功后写确定性交付结果（`requestId/provider/units/unitPrice/fee`）与 `usage_log`，这一步提交才算首次交付。后续所有恢复都复用该结果，不重新交付。
5. `DECLINE`：写 `REFUSING/UNSIGNED`，调用 `refuse({reason:"DECLINED"})`；只在收到 `AWAITING_SIGNATURE` 后返回 `UNSIGNED`。通知不明时留给 `recover` 补发。
6. `SIGN` / `DROP_REPLY`：从当前已签进度计算 `nonce+1`、`cumulative+fee`，由 session 签 `Voucher`，验证签名与摘要；先把票写入商家 `pending_*`，再写客户端 pending 并推进进度，最后才调用 `confirm`。
   - 正常 `SIGN` 且摘要一致：商家暂存票原子换入 accepted、usage 置 `ACCEPTED`，清掉客户端 pending，返回 `ACCEPTED`。
   - `DROP_REPLY` 收到成功也故意不应用它，保留旧票/新暂存，返回 `VERIFYING`。
   - 超时、断网、`RETRY`、`CHAIN_UNAVAILABLE`：保留状态，返回 `VERIFYING`，由 `recover` 核对。
   - 确定性票面错误、摘要不符：记异常，不替换旧票，抛错；冻结/关账竞态不擅自改票。

### 4.2 `recover`

`recover` 不 `reserve`、不重新交付、不新增流水；只查当前轮已有请求。

1. `ACCEPTED`：仅做本地核对后返回，不访问网关。
2. 有 pending 票或已 `TICKETED`：先 `lookup`。`CONFIRMED` 且摘要一致立即收票（即使链上已冻结，已登记的票仍可本地收妥）；摘要不一致记 `ANOMALY` 并抛 `INTEGRITY`；`EXPIRED` 记终态并抛 `EXPIRED`。
3. `RESERVED`/`AWAITING_SIGNATURE`：需要新签或重发前读 `gateway.account`，要求 `phase === "ACTIVE"` 且不是 `UNAVAILABLE/FROZEN/CLOSED`；`PAUSED`/`CLOSING` 不阻止在途补签。活跃时原样重发同一 `fee + ticket`；未登记且还没有票时按当前进度签下一张；不活跃则不签不登记，保留原状态返回。
4. 查询/账户持续不可核实：保留旧票和 pending，返回当前 `Usage`（`VERIFYING`/`UNSIGNED`），不猜成功。
5. 重复 `recover` 幂等；已 `UNSIGNED` 且活跃的请求补签后同一条 usage 原地变 `ACCEPTED`，票号/费用只增加一次。

### 4.3 `signClose`

只做本地核对和签名：校验清单身份、轮次、A/B 顺序与金额；两家当前轮不得有非 `ACCEPTED` 流水、pending 票或客户端 pending；两家清单总额分别与本地最后 accepted 票累计额相等，未消费方必须为 0。全部通过后两家商家签同一个 `Close` 并核验恢复地址；任一家验签失败整体抛错，不返回单签。不调用网关、不发交易。

### 4.4 崩溃与并发

- requestId 锁让同编号并发只执行一次；账户对锁让同一户同一商家的下一单等待前单有结论；`signClose` 按 A、B 顺序取两把对锁。不同商家可并行。
- 跨库写入顺序固定：先 usage、再商家 pending、再客户端 pending/进度；收票时先商家 accepted 更新并清 pending，再清客户端 pending。事务内绝不等待网络。
- 启动及每次操作前的本地对账只修复两类确定性的跨库残留：商家 pending 已存在但客户端 pending 缺失；商家已收票但客户端 pending 仍是同票。其余（票摘要/签名不符、accepted 与 usage 累计不符、客户端进度越界、待票错配）一律 `INTEGRITY` 失败关闭。

## 5. 已执行的模块测试

命令（Node 24 / npm 11，依赖已按锁文件安装）：

```sh
ACTORS_TEST_TMP=<本机临时目录> npm run types
ACTORS_TEST_TMP=<本机临时目录> npm test -- D
```

测试使用临时钱包、临时目录与内存网关 `test/support.ts`；不读取真实运行目录、不访问同伴数据库、不伪造 `integrated` 证据。覆盖：

- 起步 SIGN：`limit=6000, units=45, unitPrice=100`，确认前 `latest=null`，收票后 fee `4500`、nonce `1`、累计 `4500`；
- 同商家连续累计、A/B 两个票夹互不覆盖、同号幂等/冲突、费用上限与异常留档、预留失败不交付；
- `DECLINE` → `UNSIGNED` → 活跃期补签；冻结时不签；`DROP_REPLY` 后旧票 4500 保留、恢复后 5000、同账户对下一单被拦；
- 确认超时后 `recover` 原样重发同一张票、确认已落账但回复丢失后查摘要收票、无法核实保留旧票、摘要不符不替换、冻结竞态不重发未登记票；
- 两份清账签名、未消费方签 0、丢失回复时清单仍须先恢复、金额/顺序/轮次错误拒绝、错误签名者不返回单签；
- EIP-712 域与会话绑定、篡改暂存票重开报完整性错误、错误 session signer 不确认；
- 离线重开 `latest`、部署身份错配不清库、换 session 进入 epoch 2 后旧票不占新票号、两类崩溃残留修复、usage 已落库但尚无票时能恢复续签；
- 1,000 次 `units=1, unitPrice=5`：1,000 条流水、票号 1000、累计 5000、一张已收票、零暂存票（2026-12-25 本机约 10.6–11.7 秒顺序执行，仅作记录，不是并发/性能承诺）。

## 6. 仍待真实联调

当前 `actors/` 与仓库其余模块的开发起点并行存在。C 的真实 HTTP 网关、E 的实验台和 A 的金库实现可用后，需要补齐：

- 与 C、E 跑 **S2、X1、X3、X7**；验证真实 HTTP 错误码、网关关账/拒签暂停、丢回复后的端到端状态；
- 接入 A 的金库后验证实际 `settle` 差额支付、旧票与篡改票不能兑付；此前的替身测试不能代替真实链上证据。

已知边界：合约只验签名、累计额与水位，不能验实际用量或网关登记；D 的接口只暴露已收妥票，但系统仍依赖商家遵守“先登记再收票”。D 不修改共享协议、依赖或根配置。
