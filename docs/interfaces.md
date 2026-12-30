# 接口协议 v1

[Solidity 类型](../chain/shared/Types.sol) 和 [TypeScript 类型](../protocol/v1.ts) 规定字段、顺序与返回形状。本页规定调用条件、状态变化和异常。两者不一致时先修正公共约定，再继续跨模块联调。

## 1. 数据和签名

- 地址为以 `0x` 开头的 20 字节十六进制值。校验地址后按小写比较和建索引。两家地址非零且不同，以部署顺序确定 A、B。不要按字母或数值排序。
- 测试代币精度为 2。100、45、0.05 在接口中依次写作 `"10000"`、`"4500"`、`"5"`。金额、轮次、票号、区块号、时间戳和用量均用无前导零的十进制字符串，零写作 `"0"`。运算用 `bigint`，合约用 `uint256`。时间戳单位为秒。
- 用户每次清退后重开才增加 `epoch`，首轮为 1。本轮会话密钥不变。对每个 `(user,epoch,provider)`，首票 `nonce=1`，后续每笔已签认调用加 1。日常结算不改变票号、累计额或轮次。
- 请求编号在同一部署内唯一，字符集与 `runId` 相同。原请求重试沿用编号，修改上限或再次调用须换新编号。D 生成或使用 E 传入的确定性编号。每个请求只对应一次消费。

共用 [签名编码](../protocol/typed.ts)。域为 `ApiVault`、版本 `1`、实际链 ID 和金库地址。摘要取带域的 EIP-712 消息摘要，签名与消息分开传递。不要对 JSON 文本或签名本身取摘要。签名格式为 ethers 返回的十六进制字符串。

```text
Voucher(address user,address provider,uint256 epoch,uint256 nonce,uint256 cumulativeAmount)
Close(address user,uint256 epoch,address providerA,uint256 totalA,address providerB,uint256 totalB)
```

会话密钥签 `Voucher`。商家 A 和 B 分别签同一份 `Close`，即使一方没有消费也需签名。主钱包通过发送清退交易表达同意。固定向量见 [testing/v1.json](../testing/v1.json)，其中 `a45`、`a50` 和 `b15` 及两份关闭签名可离线验签。重新部署后签名域已变，必须重新签名。

## 2. 链上接口

唯一组合入口为 [ApiVault](../chain/ApiVault.sol)，构造参数依次为代币地址、商家 A 地址、商家 B 地址。B 使用 [VaultPort](../chain/shared/VaultPort.sol) 的六个内部方法，A 维护唯一的金库余额和已结水位。

| 入口 | 权限与条件 | 成功后可观察的变化 |
|---|---|---|
| `open(amount,session)` | 主钱包先授权代币，首次或清退后开通，金额大于 0、会话地址非零 | 入金，epoch 加 1，本轮两家水位和截止时间为 0，变为活跃 |
| `getAccountSnapshot(user)` | 只读，同一调用取得所有字段 | 按 `Snapshot` 顺序返回区块、轮次、会话、阶段、截止、余额、A 水位、B 水位。C 将输入 user 补回 JSON |
| `settle(ticket)` | 必须由票面商家调用。活跃或冻结且交易区块时间严格早于截止 | 验签并只支付超过本轮水位的差额。可跳过中间票号。旧票和同额票拒付 |
| `cooperativeExit(list,sigA,sigB,unpaid)` | 活跃，主钱包调用。核对清单用户、轮次、两商家顺序与签名，两总额均不低于对应水位 | 仅正差额需要匹配的票，按 A 后 B 排列，已结清的跳过，不多传票。支付及退款在同一笔交易，失败整笔回滚 |
| `freeze()` | 活跃，主钱包调用 | 进入冻结，截止为该交易区块时间加 86400 秒，重复请求不能延长 |
| `withdraw()` | 冻结且交易区块时间大于等于截止，仅主钱包 | 停止兑付，将余款退回主钱包，余额清零，清退完成 |

链上阶段 `0/1/2/3` 分别映射 `EMPTY/ACTIVE/FROZEN/CLOSED`。`_payDelta` 验证用户、本轮会话签名、指定商家、水位和余额，收款人固定为票面商家。普通入口检查调用者是否为票面商家，协同入口检查主钱包和两份最终签名，两者共用内部支付函数。协同入口不可从外部调用 `settle`。清退前保留本轮对账记录。

## 3. 网关 HTTP 接口

C 在 `127.0.0.1:3001` 挂载 [共享路由](../protocol/http.ts)。D、E 和 Web 应用通过 `httpGateway(base)` 调用，单测可传相同接口的替身。请求和响应为 JSON，成功用 HTTP 200。下表中的具名结构见 [v1.ts](../protocol/v1.ts)。运行时校验由 C 负责。

| 方法与路径 | 输入 | 返回和约束 |
|---|---|---|
| `POST /reservations` | `{requestId,user,epoch,provider,limit}` | `Receipt`。在短写事务内检查状态、同一账户对在途限制及额度，预留正上限。不同商家可并行 |
| `POST /reservations/{id}/confirm` | `{fee,ticket:{voucher,signature}}` | `Receipt`。必须为同一账户对、正费用不超过上限、票号连续、累计增量等于费用。登记、释放预留和写摘要同一事务 |
| `GET /reservations/{id}` | 路径中的 id | `Receipt`，返回持久化的当前状态。已登记时用 digest 核对暂存票 |
| `POST /reservations/{id}/refuse` | `{reason:"DECLINED"}` 或 `{reason:"TIMEOUT"}` | `Receipt`。商家已交付但用户未签认时主动报告。保留上限并暂停该用户两家新单。重复报告不重复预留 |
| `GET /accounts/{user}` | 路径中的用户地址 | `Account`，含链快照、runId、两家已登记累计额、在途总额、可接额度和接单状态 |
| `POST /accounts/{user}/prepare-close` | `{epoch}` | 先停新单。仍有在途时返回 `{status:"WAITING",pendingIds:[...]}`，清空后返回 `{status:"READY",list}`。可重复查询，不自动恢复新单 |

**Web 应用接入。** [前端](../frontend/README.md#网关联调)使用 `httpGateway('/gateway')`，由同源代理转发到 C。预留成功只表示已占用额度。交付后可报告拒签，或导入在页面外签好的 `Confirmation`，由 C 验签登记。关账返回 `READY` 时页面提供待签清单，商家签名、兑付和协同清退仍在页面外完成。v1 只支持按编号查回执，网页不能据此获取全量历史。

在本机部署中，[浏览器钱包](../frontend/README.md#使用浏览器钱包)可直接读取链上快照，逐笔确认 `approve`、`open`、`freeze` 和 `withdraw`。这些调用不经过 C。网关不可达时仍能核对链上金库、冻结或到期提款，链上余额不能代替网关的可用额度。

**Web 账户服务。** 同源 `/api/` 由 [Web 服务](../frontend/server/app.mts)处理，独立于上述六个网关接口。`GET /api/me` 查询资料和登录设备。注册、登录、修改显示名、改密、撤销登录和退出分别使用 `POST` 到 `/api/register`、`/api/login`、`/api/profile`、`/api/password`、`/api/revoke`、`/api/logout`。`POST /api/sync` 提交 `{since, bills}`，返回 `{accepted, changes, cursor, more}`，字段约束见[账户与账单存储](storage.md#5-web-账户与同步存储)。网页带上 `X-ApiVault: 1`，写请求使用同源 JSON，已登录操作另附 `X-Account-Id` 与服务端会话核对。Web 登录不参与 C 的接单判断、D 的签票或链上授权。

**一次调用的状态。** `RESERVED` 为已占额，`AWAITING_SIGNATURE` 为拒签待补，均返回 `digest:null`。正常签票或补签后为 `CONFIRMED`，带摘要。清退时把仍未签认的记录改为 `EXPIRED`。已确认记录留作历史核账，能否兑付仍由链上阶段判定。

**幂等与恢复。** 同编号同参数再次预留时返回原有请求的当前状态，不增加占用。预留被最终拒绝时，原编号重试或查询仍返回原业务错误。改参数须换新编号。已登记的相同确认返回原登记结果，不能因水位已推进而重复计算。换字段或换票返回 `CONFLICT`。已确认请求不能经拒签通知回退。允许已在途的合法请求在活跃期完成补签。最后一笔拒签解决后，仅在尚未关账、无账目异常且状态仍活跃时恢复接单。

**停单次序。** 按优先级判断接单状态。链不可核实或未开通用 `UNAVAILABLE`，已清退用 `CLOSED`，冻结用 `FROZEN`。活跃账户优先保留 `CLOSING`，其次是核账异常或拒签导致的 `PAUSED`，只有 `OPEN` 可以接受新预留。关账开始后只能完成清退或转入单方冻结。网关已登记但商家未收到回复时，商家仍须核对自己的票再签最终清单。

**错误返回**统一为 `{code,message}`，调用方按 code 分支。HTTP 400 的 `INVALID` 表示字段格式或费用非法，404 的 `NOT_FOUND` 表示编号不存在，422 的 `BAD_TICKET` 表示验签或票面校验失败。409 区分 `NO_BUDGET`、`BUSY`（同商家在途）、`CONFLICT`、`NOT_OPEN`。503 的 `RETRY` 表示短暂事务冲突，`CHAIN_UNAVAILABLE` 表示链状态无法核实。超时或断开时先核对请求编号再重试，不能假设服务端未执行。

## 4. 客户端、服务商与实验台

D 导出 `createActors(deps)`，参数和返回结构见 [ActorDeps 与 Actors](../protocol/v1.ts)。E 在开通后从快照读取 epoch 并注入实例，重开时按新轮次、会话身份重新创建。不同商家独立存票。单次费用为 `units × unitPrice` 个最小单位，测试输入由 E 指定，用量和单价均为正整数。实际费用超出上限则拒绝登记，记录异常待核对。

| 方法 | 行为 |
|---|---|
| `invoke({request,units,unitPrice,mode})` | 默认 `SIGN`。预留成功后才产生用量。`DECLINE` 调拒签接口，返回 `UNSIGNED`。`DROP_REPLY` 在确认已发出后忽略成功响应，保留暂存票并返回 `VERIFYING`。正常收妥票后返回 `ACCEPTED` |
| `recover(requestId)` | 拒签后在活跃期补签，或查询登记并比对摘要。未登记且仍允许确认时原样重发。不能核实就保留旧票，不重跑服务或重复累加 |
| `latest(provider)` | 仅从该商家本地取本轮已收妥的最新有效票，无则返回 null。必须能离线读取 |
| `history(provider)` | 返回本轮逐笔用量记录，同编号只有一条。不用历史票数组代替业务流水 |
| `signClose(list)` | 两家各自对照最新已确认票面和本地未决请求。两家都同意才返回 `sigA,sigB`。未消费方核对 0 后仍签字 |

一次交付后若登记回复丢失，D 停止该账户对的下一单，保留上一张有效票和新暂存票。冻结后禁止新增签认和登记，窗口内只提交已核实的票。关停网关后实验台直连链，链下不可核实的金额记为不可用。
