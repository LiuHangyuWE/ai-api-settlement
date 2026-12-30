# D 模块实现说明：客户端与两家服务商

本文记录 `actors/` 的实际结构与恢复规则，便于 C、E 联调及后续复核。正式设计报告在本组定版后统一编写。

## 1. 全项目目标架构

下图展示计划中的部署关系。上游基线 `a2de6e7` 已包含 A 的 [VaultCore.sol](../chain/core/VaultCore.sol)、B 的退出逻辑和 C 的网关。D 的本地链联调用独立测试脚本编排，E 的 `lab/run.ts` 尚未合入该基线。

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
| `store.ts` | 三个 SQLite 的建表、迁移、部署身份核对、预留参数、流水和票据事务 |
| `orchestrator.ts` | 状态机、幂等、账户对锁、网关不确定性、恢复对账、`signClose` 核对 |
| `locks.ts` | 进程内 requestId 与账户对锁 |
| `test/support.ts` | 临时钱包、内存网关、临时库夹具与故障注入辅助 |
| `test/*.test.ts` | D 的业务、完整性、清账、持久化与千次累计测试 |
| `test/gateway-integration.ts` | 通过本机 HTTP 单独联调 C 的网关，使用注入的链快照 |
| `test/baseline.test.ts` | 仓库原有固定样例基线；保持不动 |

`createActors` 除 v1 的五个方法外，额外提供 `close(): Promise<void>`，等待在途调用后关闭三个数据库；不影响 `CreateActors`/`Actors` 类型。实验台不调用它也可以。一个 `dataDir` 约定只由一个 D 实例使用，锁是进程内锁，不提供跨进程租约。

## 3. 数据与身份

路径为 `dataDir/client.sqlite`、`dataDir/A.sqlite`、`dataDir/B.sqlite`，与 `docs/storage.md` 的 D 部分一致。

- 三个库各有一行 `deployment`：`run_id, chain_id, vault, schema_version`，另校验固定的 `user`、`provider_a`、`provider_b`；A/B 库另校验各自的 `provider`。
- `schema_version` 为整数 `1`。首次打开空库时建立 v1；已有库必须通过身份核对，否则报 `INTEGRITY`，不删除、不清空、不降级。商家库另有内部 `store_meta.storage_revision`；旧 v1 库在核对身份后一次迁移到当前结构（显式非空 `request_id`、`notice_reason`、`request_decision`、`result_json.limit` 和十进制秒时间戳），迁移失败整体回滚。
- 不把 `epoch`、`session` 作为跨轮固定身份：清退重开可以复用同一个 `dataDir`，换新轮次/新会话密钥；旧 epoch 的记录保留，但任何公开方法只看当前 `epoch`。
- `client.sqlite` 的 `signing_state` 主键为 `(user, epoch, provider)`；`pending_id/pending_ticket_json` 同时为空或同时有值。
- 每个商家的 `usage_log` 以非空 `request_id` 为主键；`state` 只取 `UNSIGNED / VERIFYING / ACCEPTED`。内部另有 `stage / mode / error_code / notice_reason`。`notice_reason` 只在待发拒签通知时为 `DECLINED / TIMEOUT`。
- 商家库的 `request_decision` 保存交付前的请求参数。`RESERVING` 表示预留结果未核实，`RESERVED` 表示网关已确认预留，两者都保存调用模式。新号超限记为 `OVER_LIMIT`。这些记录都不进入 `history`。
- 商家库从修订版 2 升至 3 时保留流水和票据。旧版未查询网关就写入的超限决定标记为 `LEGACY_OVER_LIMIT`，原参数可离线重放。若旧决定或未核实的预留挡住 E 原单，须先查到 `RESERVED`，再用完整参数重放 `reserve` 并得到确认才可纠正。C 不保存用量和单价，因此不能靠网关回执修改同一预留的计价参数。
- `anomaly_log.created_at` 和新增审计写入统一用无前导零的十进制 Unix 秒字符串。
- 每个商家的 `ticket_slot` 以 `(user, epoch, provider)` 为主键；accepted 三元组、pending 三元组分别全空或全部有值。两张票都必须能对应到 `usage_log`。
- 内部 `anomaly_log` 只用于异常留档，不进入 `history` 的对外流水；`history` 每条只返回用量和状态，不复制整份签名。
- SQLite 使用 `node:sqlite` 自带驱动，独立连接，WAL，短 `BEGIN IMMEDIATE` 事务。事务内不 `await`，不假装跨库原子。

### 状态

| 内部 `stage` | 对外 `state` | 含义 | 自动后续 |
|---|---|---|---|
| `DELIVERED` | `VERIFYING` | 非拒签请求预留成功、首次 usage 已提交，尚无票 | 仅 `recover` 在活跃期续签；旧的 `DECLINE` 残留先补拒签通知 |
| `REFUSING` | `VERIFYING` | 正在等待签名，预写 `TIMEOUT` 供中断后恢复 | 正常等待期间允许另一家接单。中断后由 `recover` 核对并补报 |
| `REFUSING` | `UNSIGNED` | 已拒签或超时，`notice_reason` 持久化原因，`refuse` 尚未确认 | D 暂停两家新单，`recover` 幂等补发对应原因的通知，确认前不签票 |
| `UNSIGNED` | `UNSIGNED` | 已确认拒签，无票 | `recover` 在链上活跃期补签 |
| `TICKETED` | `VERIFYING` | 已签并暂存，尚未收妥；含丢回复、重试、确认未决 | `recover` 查询并按需原样重发 |
| `ACCEPTED` | `ACCEPTED` | 摘要一致的登记已收妥，本地票已替换 | 终态，可继续下一单/签清单 |
| `EXPIRED` | 保留 `VERIFYING` 或 `UNSIGNED` | 网关明确表示预留失效 | 终态，不再签/登记，阻止清账 |
| `ANOMALY` | 保留 `VERIFYING` 或 `UNSIGNED` | 摘要、票面、增量或签名等确定性冲突 | 终态，需人工核对，阻止继续和清账 |

`DROP_REPLY` 不是单独持久状态：`confirm` 已成功但故意不应用，`stage` 保持 `TICKETED`、返回 `VERIFYING`，旧 `accepted` 票不动。

### 不变量

1. `last_nonce / cumulative_amount` 是已签出进度：签出的票通过本地 EIP-712 验签并暂存后推进；存在 pending 时禁止为该 `(user, epoch, provider)` 再签新票。`latest` 只读 `ticket_slot.accepted_*`。首次交付、补签和重发确认前必须核实当前账户与轮次；已登记摘要核对例外。
2. 每个 `requestId` 只交付一次，同一商家库只有一条 `usage_log`，同时不会出现在另一家库。重复同号同参数按持久状态重放：普通状态返回已有 `Usage`，`REFUSING` 持续报 `UNVERIFIABLE`，`ANOMALY`/`EXPIRED` 保持对应终态错误且不访问网关、不签票、不登记；改参数或换商家是 `CONFLICT`。
3. 只有本地重新计算 `voucherDigest`、确认回执摘要、票面签名、用户/商家/轮次、nonce 与累计增量、用量/单价重算费用和首次交付记录全部一致，才把暂存票换入 `accepted`。旧票在新票确认前一直保留。`DROP_REPLY` 的成功响应正文不参与判定，只由恢复查询核对。
4. `history` 只列当前轮的逐笔流水，顺序为首次交付顺序，不把历史票数组当流水。
5. `signClose` 要求当前轮两家均无未决预留或暂存票，所有流水都已收妥，清单累计与各自末票一致。任一条件不满足，两家都不签名。该检查纯本地，不访问网关。

## 4. 关键流程

### 4.1 `invoke`

1. 校验输入并计算 `units × unitPrice`。按请求编号和账户对加锁，检查两家已有流水和决定。改商家、轮次、上限、用量或单价均报 `CONFLICT`。已有流水按状态重放，同商家其他流水未决时拒绝新单。若另一家有待确认的拒签或超时通知，即使 C 仍为 `OPEN`，D 也只允许重放已有编号。对本地未核实的编号先查 C，包含 E 直接预留的入口。自动重试也会检查此限制。C 收到通知后由其接单状态控制新单。
2. 本地无记录且费用超限时先调用 `lookup`。只有 `NOT_FOUND` 才在一个事务内记下 `OVER_LIMIT` 与异常，不占额。查询中断时不写永久决定。若 E 已预留，D 用完整参数重放 `reserve`，由 C 核对商家与上限。即使上限相同但首次传入的用量过大，也保留原预留供有效调用继续。
3. 正常调用在首次 `reserve` 前保存 `RESERVING`，收到确认后先记为 `RESERVED`，再核实账户。回执丢失或首次账户核实失败后，重开仍须用原参数和模式重试 `invoke`。完整参数的 `reserve` 最多尝试三次，单凭 `lookup` 不能确认参数。首次预留明确被拒时清除本次待核记录。
4. 预留核对成功后再读取 `gateway.account`，严格核对 runId、用户、轮次、会话、阶段与接单门；冻结、关闭、轮次不符或无法核实时不写交付。门的检查在首次交付和任何新签票或重发确认之前；已登记票的 `lookup + digest` 本地收票不受此门限制。
5. 通过后在同一事务内删除待核记录并写入首次交付流水 `usage_log`。后续 `recover` 只处理已交付流水，重算并核对 `requestId/provider/units/unitPrice/fee/limit`，不重新交付。
6. `DECLINE`：首条 `INSERT` 直接写 `UNSIGNED / REFUSING / notice_reason=DECLINED`，不经过 `DELIVERED`。随后调用 `refuse({reason:"DECLINED"})`；只在收到 `AWAITING_SIGNATURE` 后返回 `UNSIGNED`。通知不明时保留原因，由 `recover` 补发。
7. `SIGN` 和 `DROP_REPLY` 从当前已签进度计算 `nonce+1`、`cumulative+fee`。首次签票前先写入兜底的 `TIMEOUT` 通知意图。签名成功后核验签名与摘要，先写商家暂存票，再写客户端待核票并推进进度，最后调用 `confirm`。
   - 收到登记回执并核对摘要后，在商家事务内按暂存编号、摘要和已核验的完整票据正文更新票槽及流水。任一字段不符就回滚，保留原已收票和待核流水。成功后清除客户端待核票。
   - `DROP_REPLY` 等待真实 `confirm` 调用；若调用成功，确认前不解析或使用任何成功响应字段（包括 digest），保留旧票/新暂存，返回 `VERIFYING`。恢复只通过查询核对本地摘要。
   - 签名器的 `ACTION_REJECTED` 仅在 `reason="rejected"` 时按 `DECLINED` 处理。结构化 `code="TIMEOUT"` 和原有超时类型按 `TIMEOUT` 处理。D 先保存通知原因再调用 `refuse`，确认后返回 `UNSIGNED`。补签再次失败时不改发已确认的原因。错误签名者仍报 `INTEGRITY`。
   - 确认超时、断网、`RETRY`、`CHAIN_UNAVAILABLE`：保留状态，返回 `VERIFYING`，由 `recover` 核对。
   - 确定性票面错误、摘要不符：记异常，不替换旧票，抛错；冻结/关账竞态不擅自改票。

### 4.2 `recover`

`recover` 不 `reserve`、不重新交付、不新增流水；只查当前轮已有请求。

1. `ACCEPTED`：仅做本地核对后返回，不访问网关；`ANOMALY`/`EXPIRED` 保持终态。
2. 候选请求进入签票、重发确认或收票前，重新从正整数 `units × unitPrice` 算费，并核对原始 `fee`、首次交付上限和 `result_json` 的全部字段。不一致就把该请求标为 `ANOMALY`、抛 `INTEGRITY`，不签票、不登记，已收票保持不动。
3. 有 pending 票或已 `TICKETED`：先 `lookup`。`CONFIRMED` 且摘要一致立即收票（即使链上已冻结，已登记的票仍可本地收妥）；摘要不一致记 `ANOMALY` 并抛 `INTEGRITY`；`EXPIRED` 记终态并抛 `EXPIRED`。
4. 需发拒签通知：按持久化的 `notice_reason` 先核对/补发 `refuse`；`lookup` 已为 `AWAITING_SIGNATURE` 只确认本地状态，否则必须等到 `refuse` 确认。旧的 `mode=DECLINE` 且残留为 `DELIVERED` 时先规范成 `REFUSING/DECLINED`，禁止直接签票。通知不明时保留原因并返回，不签票或确认。
5. `RESERVED`/`AWAITING_SIGNATURE`：需要新签或重发前读 `gateway.account`，要求完整身份与当前实例一致、`phase === "ACTIVE"` 且不是 `UNAVAILABLE/FROZEN/CLOSED`；`PAUSED`/`CLOSING` 不阻止在途补签。活跃时原样重发同一 `fee + ticket`；未登记且还没有票、且拒签通知已确认（若有）时，按当前进度签下一张；不活跃则不签不登记，保留原状态返回。
6. 查询/账户持续不可核实：保留旧票和 pending，返回当前 `Usage`（`VERIFYING`/`UNSIGNED`），不猜成功。
7. 重复 `recover` 幂等；已 `UNSIGNED` 且活跃的请求补签后同一条 usage 原地变 `ACCEPTED`，票号/费用只增加一次。通知与补签可在同一次恢复中依次完成，但 `refuse` 必须先于签名/登记生效。

### 4.3 `signClose`

先校验清单身份、轮次、A/B 顺序与金额。持有两家锁时，复用本地对账查出的未决流水，检查商家与客户端暂存票，并检查当前用户、轮次和商家的 `request_decision`。即使尚未交付，`RESERVING` 或 `RESERVED` 也会阻止签名。原参数重试完成交付后转由流水约束。交付前完整重放已核实的终态会清除临时记录，超限决定和旧轮预留不阻止当前轮签名。

两家清单总额分别与本地最后已收票累计额相等，未消费方必须为 0。全部通过后两家商家签同一个 `Close` 并核验恢复地址。任一家验签失败整体抛错，不返回单签。不调用网关、不发交易。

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
- 冻结后旧 `RESERVED` 不产生首次交付/签票；不确定预留只信完整 `reserve` 的参数核对；`OVER_LIMIT` 同号同参数幂等、改上限冲突；
- 签名超时持久化 `TIMEOUT` 待通知原因并暂停新单，通知中断可跨重开恢复，补签和登记各一次；新 `DECLINE` 首插即 `REFUSING`，旧残留也先补拒签通知；
- 恢复前重算费用并核对首次交付上限/记录，篡改流水时保留旧票并报 `INTEGRITY`；`DROP_REPLY` 忽略坏的成功响应摘要，正常 `SIGN` 和恢复查询仍拒收错摘要；
- `usage_log.request_id` 非空；旧 v1 库迁移保留数据并把审计时间转换为十进制秒；
- 确认超时后 `recover` 原样重发同一张票、确认已落账但回复丢失后查摘要收票、无法核实保留旧票、摘要不符不替换、冻结竞态不重发未登记票；
- 两份清账签名、未消费方签 0、丢失回复时清单仍须先恢复、金额/顺序/轮次错误拒绝、错误签名者不返回单签；
- EIP-712 域与会话绑定、篡改暂存票重开报完整性错误、错误 session signer 不确认；
- 离线重开 `latest`、部署身份错配不清库、换 session 进入 epoch 2 后旧票不占新票号、两类崩溃残留修复、usage 已落库但尚无票时能恢复续签；
- 1,000 次 `units=1, unitPrice=5`：1,000 条流水、票号 1000、累计 5000、一张已收票、零暂存票（2026-12-28 本机约 10.6 秒顺序执行，仅作记录，不是并发/性能承诺）；
- 同号重复 `invoke` 在拒签通知未确认、签名 `TIMEOUT` 未确认、`ANOMALY` 与 `EXPIRED` 终态均保持对应错误；已确认 `DECLINED` 后补签超时不改发 `TIMEOUT`，后续恢复只补签和确认一次。

## 6. C 与 D 的 HTTP 联调

在仓库根目录运行 `node --test actors/test/gateway-integration.ts`。该命令单独执行，依赖 C 的网关实现。测试以 Fastify 启动本机临时端口，通过共享 HTTP 客户端调用 C，使用独立的临时 SQLite 和钱包。链快照由测试注入，预留入口由测试模拟 E。用例覆盖 S1 竞争预留、S2 链下千笔累计、X1 丢回复、X3 未登记票隔离、X7 暂停与关账，以及 PR #8 的预留和签名器回归。

PR #9 增加两种未决预留的关账回归，以及拒签、超时和仅丢通知回复时的跨商家停单回归。历史记录见 [dbad130 自测](evidence/D-self-test/README.md) 和 [PR #8 复测](evidence/PR8/README.md)。

## 7. A、B、C、D 本地链联调

在根目录先执行 `npm run compile`，再执行 `node --test actors/test/chain-integration.ts`。每例独立部署 TestToken 和 ApiVault，C 通过 RPC 获取真实快照，D 通过 HTTP 调用 C。测试核对代币余额、链上回执、失败交易的回滚原因和网关账本。具体场景、故障注入和 E 尚待验证的部分见 [PR #9 复测记录](evidence/PR9/README.md)。

已知边界：合约只验签名、累计额与水位，不能验实际用量或网关登记；D 的接口只暴露已收妥票，但系统仍依赖商家遵守“先登记再收票”。D 不修改共享协议、依赖或根配置。
