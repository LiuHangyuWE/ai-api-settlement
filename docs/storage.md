# 账本与票据库数据字典

这份字典固定跨模块可观察的含义、字段名和唯一性。C 与 D 各自在自己的目录写建表、迁移和事务代码。允许增加内部列或索引。联调只走 HTTP、模块函数和链上快照，任何模块都不需要读取另一模块的表。

## 1. 数据归属

| 数据 | 唯一写入者 | 其他人如何核对 |
|---|---|---|
| 金库余额、轮次、会话授权、水位、阶段、截止时间 | A 的金库，B 通过内部方法请求变更 | `getAccountSnapshot`、ERC-20 余额与交易回执 |
| 已登记额度、在途预留、停单与核账状态 | C，`gateway/ledger.sqlite` | `Gateway.account` 和 `Gateway.lookup` |
| 用户已签进度、未决签认 | D 中的客户端，`actors/client.sqlite` | 客户端方法与业务流水 |
| 两家商家的独立票据、用量和交付记录 | D 中的各商家，`actors/A.sqlite`、`actors/B.sqlite` | `Actors.latest`、`Actors.history` |
| 测试输入、实测与证据索引 | E，`evidence/` | 对照公开交易、脱敏结果与用例编号 |

路径均相对 `runs/<runId>/`。每个 SQLite 文件有一条 `deployment` 记录，含 `run_id`、`chain_id`、`vault`、`schema_version`，首版为整数 1。启动先比对部署身份，错配停止，不清空后冒充同一轮。D 的两个商家库各记录自己的 `provider` 并校验身份。

### 通用规则

除特别标明，字段为非空 `TEXT`。`user`、`provider`、`vault`、`session` 是规范化后的地址。金额、时间戳、票号、区块、轮次、用量为无符号整数字符串，使用 [uint](../protocol/typed.ts) 转换再比较。SQLite 文本排序会把 `"100"` 放在 `"9"` 前面，禁止据此选择最新金额或票号。可空字段只有在相应数据未产生或已清理时才能为 NULL，未知值不冒充 0。

## 2. C 的网关库

| 表与主键 | 其余字段 | 字段含义与约束 |
|---|---|---|
| `account_snapshot`，主键 `user` | `block_number, epoch, session, phase, deadline, balance, settled_a, settled_b` | 一行保存一次完整链上读取。两家水位和余额一起替换，只接收更高区块的快照 |
| `account_control`，主键 `(user,epoch)` | `closing` 整数 0 或 1，`pause_reason` 可空 | 关账标志只在新轮重置。拒签或核账失败时保留暂停原因。不能让补签把关账标志清掉 |
| `provider_ledger`，主键 `(user,epoch,provider)` | `last_nonce, registered_total, last_digest` | 首次为 0、0、NULL。仅确认新请求时共同推进。已结水位仍以快照为准 |
| `reservation`，主键 `request_id` | `user, epoch, provider, limit_amount, status, fee, nonce, cumulative_amount, digest, reason` | 分别对应请求、轮次、商家、上限、状态、实际费用、票号、累计额、摘要、拒签原因。后五项在产生前可空。已确认必须有费用、票号、累计额和摘要 |
| `rejected_request`，主键 `request_id` | `user, epoch, provider, limit_amount, code` | 已作最终业务拒绝的预留请求保留原参数和错误码，重复请求返回原拒绝。瞬时数据库忙、断网不写为永久拒绝 |

**一致性检查**

- 每个请求编号在同一部署的成功和拒绝记录中只能出现一次。可使用单张表的内部拒绝状态实现同等约束。新请求必须匹配当前轮次。同编号先核对原参数，再判断是否重试，不能把已入账的重试当新请求拒绝。
- `reservation` 关联同一 `(user,epoch,provider)` 的商家账。对状态为 `RESERVED` 或 `AWAITING_SIGNATURE` 的记录，该组合最多一条。已登记的 `(user,epoch,provider,nonce)` 唯一。拒签待补仍占用费用上限。
- 在 `BEGIN IMMEDIATE` 以内完成查额和预留。在另一次短事务里登记支票、更新商家账、释放预留。任何一环失败整体回滚。RPC、模拟调用和等待用户签名均在写事务之外完成。
- 拒签记录未清时两家均暂停新单。活跃期间可补签已预留的请求。重新接单前确认同一用户无其他待补请求、无异常、无关账标志。冻结后停止新登记，清退时未完成预留转为 `EXPIRED`。
- 网关启动或收到区块和回执后统一重查当前快照。对同一用户拒绝用旧区块覆盖新快照。重开时只汇总本轮，旧行保留供对账。清退或过期金额不再计入可接单额度。

### 对外数值

```text
registeredA/B = 对应商家本轮 registered_total
reserved      = 本轮所有 RESERVED 和 AWAITING_SIGNATURE 的 limit_amount 之和
available     = balance - (registeredA - settledA) - (registeredB - settledB) - reserved
```

只在 `gate=OPEN` 且链与账本均可核实时返回可接单数字，其他状态返回 `available:null`。水位高于登记累计额、计算结果为负、部署不一致或快照无法核实时停单并记录原因，不把差额截成 0。网关完全离线时 E 把链下字段整体标为不可核实。

## 3. D 的客户端库与两家商家库

| 数据库与表 | 主键 | 其余字段与用途 |
|---|---|---|
| 客户端 `signing_state` | `(user,epoch,provider)` | `last_nonce, cumulative_amount` 保存本轮签认进度。`pending_id, pending_ticket_json` 可空，用于原样重发尚未核对的签票 |
| 商家 `usage_log` | `request_id` | `user, epoch, provider, limit_amount, units, unit_price, fee, result_json, state`。保存首次实际交付结果及状态，同编号只交付一次，金额由用量与单价计算 |
| 商家 `ticket_slot` | `(user,epoch,provider)` | `accepted_id, accepted_ticket_json, accepted_digest` 为上次收妥的票。`pending_id, pending_ticket_json, pending_digest` 为暂存票。两组三元字段分别全空或全部有值 |

`ticket_json` 遵守 `SignedVoucher`。签名和票面一起保存。已收票与暂存票都能找到本商家对应的 `usage_log`。`usage_log.state` 取 `UNSIGNED / VERIFYING / ACCEPTED`。如需内部执行状态由 D 自定，不作为对外结果。客户端和商家各自提交本地事务，不能假设一次写入覆盖两个库。

新请求成功交付后，先写入流水和待核票，再请求网关登记。编号与摘要相符才替换已收票，清空暂存并把流水置为 `ACCEPTED`。丢失回复保留两张票，等待核对。拒签时只有流水和预留，没有可兑付的新票。1,000 次正常调用结束后应有 1,000 条业务流水、一张已收票、零张暂存票。不要把 1,000 份完整签名复制进流水。

## 4. Web 应用的浏览器存储

[Web 应用](../frontend/src/usePlatform.tsx)使用当前站点的 `localStorage`。下表前五项为访客键名，登录后将其 `apivault.` 前缀替换为 `apivault.member.<账户 ID>.`，退出登录时保留各自的本机缓存。演示账本与网关记录分开保存，切换模式不会把演示记录提交给 C。

| 键 | 内容 |
|---|---|
| `apivault.demo.v1` | 浏览器演示账本和模拟时间偏移。可在「接入设置」重置 |
| `apivault.deployment` | 连接样例网关或 C 所使用的公开部署信息。返回演示模式时移除 |
| `apivault.receipts.<chainId>.<vault>.<runId>.<user>.<epoch>` | 当前浏览器发起或查询过的请求摘要，按部署、用户和轮次隔离。预留前先记为 `UNKNOWN`，结果不明时可按原编号查询 |
| `apivault.demo.series` | 重置演示后启用新的系列编号，避免相同轮次覆盖旧账单 |
| `apivault.statements.<来源标识>` | [历史账单](../frontend/src/archive.mts)及待上传标志。按演示系列与轮次、网关部署与轮次或导入的账单 ID 分开存放。兼容旧版有效回执 |
| `apivault.device`、`apivault.identity.changed` | 浏览器随机生成的四位设备显示码和通知其他标签页重新核实身份的随机值，均不具备登录能力 |
| `apivault.sidebar`、`apivault.hideBalance` | 桌面侧栏折叠状态和概览的金额显示偏好 |

待确认的链上交易哈希单独写入当前标签页的 `sessionStorage`，键为 `apivault.tx.<chainId>.<vault>.<runId>.<user>`。同一标签页刷新后打开金库会继续查询，拿到成功或失败回执就移除，不会自动重发交易。调用记录的筛选、页码和请求编号可出现在网址的 `#records` 片段中。切换部署后同一链接只在当前环境内查找。

网页不保存私钥或导入的票据签名。网关模式下的实时额度和关账准备结果只保存在页面内存中，账单另存已知的阶段、登记和结算累计等历史数据。刷新后须重新查询原请求，只有明确收到 `NOT_FOUND` 才能按原参数重试未决预留。网关不可达时隐藏旧额度，历史账单不能代替 C 的账本、D 的持票记录或 E 的运行证据。

## 5. Web 账户与同步存储

[账户服务](../frontend/server/app.mts)单独使用仓库根目录的 `.apivault/accounts.sqlite`，可通过 `APIVAULT_ACCOUNT_DB` 指定其他持久化文件。它位于 `runs/` 之外，不参与实验部署。数据库、日志和备份不得提交到版本库或放入静态目录。下表中的时间均为 Unix 毫秒。

| 表 | 内容与约束 |
|---|---|
| `users` | Web 账户 ID、唯一的小写用户名、显示名、带随机盐的 scrypt 密码哈希和创建时间。与链上用户地址分开 |
| `sessions` | 会话 ID、所属账户、令牌摘要、设备显示名、创建与过期时间。浏览器持有 7 天有效的 `HttpOnly`、`SameSite=Strict` Cookie，限 `/api`，HTTPS 站点启用 `Secure`。改密后为当前设备重建会话并撤销其他登录 |
| `statements` | 每个 `(user_id, id)` 存一份最新账单 JSON。`revision` 为服务端递增序号，供当前账户分页同步 |

[账单格式](../frontend/src/statement.mts)只接受来源、运行编号、链 ID、金库与用户公开地址、轮次、阶段、设备、更新时间、调用明细和已知金额等指定字段。调用和演示结算明细各最多 5000 条，金额保留最小单位整数字符串。访客主动导入时沿用原账单 ID，标为 `imported: true`。每台设备独立归档，只有本机产生的账单及明确导入的副本进入上传队列。

[同步服务](../frontend/server/sync.mts)在事务中校验同一账单的来源、部署、轮次、设备和导入标记。只有更新的 `updatedAt` 才替换原记录，重复或过时的上传返回已存版本。单次请求上限 4 MiB，最多 10 张，单张上限 2 MiB。客户端每次上传一张，按 `revision` 拉取变更，每页最多 25 张，账单内容合计最多 2 MiB。其他设备的账单仅在页面内存中查阅，重新打开页面从头拉取。断线时保留待同步标志，恢复连接、页面重新可见或前台定时检查时重试。
