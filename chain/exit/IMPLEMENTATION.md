# B 模块实现说明：双通道退出

本文件只描述 `chain/exit/` 的退出逻辑、测试方式与验证结论。余额、水位、代币支付与退款全部经 [VaultPort](../shared/VaultPort.sol) 交给 A，本模块不持有账本。

## 1. 改动文件

| 文件 | 说明 |
|---|---|
| `chain/exit/VaultExit.sol` | 实现 `cooperativeExit`、`freeze`、`withdraw`，删除 `ExitPending` |
| `chain/exit/test/exit.test.ts` | 基于 `ExitHarness` 的独立测试，10 项新增用例 |
| `chain/exit/IMPLEMENTATION.md` | 本说明 |

未改动任何共享文件（根配置、锁文件、`chain/shared/`、`chain/ApiVault.sol`、`protocol/`、`testing/`、`tools/`、`docs/`）。

## 2. 实现要点

- `freeze()`：只以 `msg.sender` 的账户为准，阶段必须为 `Active`，写入截止时间 `block.timestamp + 86400`。重复冻结因阶段已变为 `Frozen` 而回滚，不能借重复调用延长期限。
- `withdraw()`：只以 `msg.sender` 的账户为准，阶段必须为 `Frozen` 且 `block.timestamp >= deadline`，随后调用 `_closeAndRefund(msg.sender)`。未冻结、提前提款、重复提款均失败。该边界与 `docs/interfaces.md` 中 `settle` 的“交易区块时间严格早于截止”互补：截止前一秒商家可结、用户不可提；截止时刻起商家拒付、用户可提。
- `cooperativeExit(list, sigA, sigB, unpaid)`：
  - 核对调用者账户处于 `Active`、`list.user == msg.sender`、`list.epoch == snapshot.epoch`；
  - 从 `_providers()` 读取部署顺序确定的 A、B，严格核对 `list.providerA`、`list.providerB`，不按地址排序；
  - 要求 `totalA >= settledA` 且 `totalB >= settledB`，防止清单回退水位；
  - 清单摘要由 `Close` 类型哈希经 `_typedHash` 加上 EIP-712 域得到，域为 `ApiVault`、版本 `1`、本次链 ID 与实际金库地址，字段与 `protocol/typed.ts` 的 `closeTypes` 一致；两份签名分别还原并核对为商家 A、商家 B；
  - 仅正差额商家需要支票，支票数量必须与正差额商家数完全相等，按 A 后 B 的次序核对每张票的 `user`、`epoch`、`provider`、`cumulativeAmount` 后再调用 `_payDelta`；
  - 最后调用 `_closeAndRefund(msg.sender)`。任一校验或支付失败都会回滚整笔交易，包括前面已完成的内部兑付。
- `_verifyExit`、`_closeHash`、`_payChecked` 均为 `private`，不扩充 `ApiVault` 的对外 ABI；拆分同时规避了 Solidity 的 Stack too deep。
- 外部入口只有 `freeze()`、`withdraw()`、`cooperativeExit(...)` 三个，`ExitPending` 已删除。

## 3. 资金路径与失败状态

- 发起人：只有账户主钱包本人（`msg.sender`）可以发起三种退出入口，他人无法代签或代提。
- 协同清退：正差额商家各领一次差额，`_closeAndRefund` 把剩余余额退给主钱包，账户余额归零、阶段变为 `Closed`。
- 冻结与提款：冻结不改余额与水位；到期提款一次退回全部余额并清退，重复提款不会二次退款。
- 失败回滚：任一清单校验、支票校验或内部兑付失败，水位、余额、退款记录与调用计数全部回到交易前，账户仍保持原阶段，用户随后仍可单方冻结。

## 4. 运行与验证

```sh
npm ci
npm run types
npm test -- B
npm run check
```

Node 24.18.1、npm 11.16.0 下实测：

- `npm run types`：通过。
- `npm test -- B`：11 项全部通过（原有基线 1 项 + 新增 10 项）。
- `npm run check`：全仓 15 项测试全部通过。

真实模块与替身：

- 真实：`VaultExit` 的全部退出逻辑、真实钱包与 EIP-712 签名、真实 Hardhat 本地链与区块时间。
- 替身：`ExitHarness` 预置账户状态、记录内部调用并模拟兑付与退款，不验消费票签名、不转 ERC-20；消费票字段的核验在 `VaultExit` 内完成。

用例与预期结果：

| 用例 | 预期结果 |
|---|---|
| B 接口基线 | 独立部署测试账本并推进区块时间 |
| B 冻结 | 只冻结调用者本人活跃账户，截止与冻结交易所在区块时间差 86400 秒，重复冻结不延长 |
| B 双方清退：无差额的 A 跳过 | 只兑付 B 尾款，退款 3500，账户清退，内部兑付调用 1 次 |
| B 双方清退：仅 A 有尾款 | 跳过无差额的 B，只兑付 A，退款 5000；清退后再冻结或提款失败 |
| B 双方清退：两家均有尾款 | 按 A、B 次序各兑付一次；两家均无尾款时全部跳过并退还全部余额 |
| B 双方清退：第二次内部兑付失败 | 水位、余额、退款与调用计数整笔回滚，之后仍可单方冻结 |
| B 清单校验 | 缺签、错签、签名互换、错误链 ID、错误合约地址、冒充他人、错轮次、商家顺序调换、总额低于水位、非活跃阶段均整笔回滚 |
| B 支票校验 | 缺票、多票、无差额商家多传票、错序、票面用户／轮次／商家／金额不符、第一张已付后第二张失败均整笔回滚 |
| B 到期边界 | 截止前一秒提款失败，截止时与截止后一秒成功；每个边界独立初态，用回执区块时间戳核对 |
| B 提款权限 | 未冻结、提前提款、重复提款失败，且只影响调用者本人账户 |
| B 失败恢复 | 协同清退失败后仍可单方冻结并到期提款 |

## 5. 当时的验证范围与后续联调

- 上述记录来自 B 独立测试。当时 A 的 `VaultCore` 仍为 `CorePending` 占位，尚未运行真实组合合约联调。全量编译的 `Unreachable code` 警告来自占位实现中无条件回滚的 `_snapshot`、`_providers` 等函数。
- A 的实现已通过 [PR #3](https://github.com/LiuHangyuWE/ai-api-settlement/pull/3) 合入。系统验收时仍需与 A、E 在同一版本的 `ApiVault` 上复核 [S4A、S4B、X4 至 X6](../../docs/acceptance.md)，核对实际代币余额、截止时商家拒付、清退重开后旧票与旧预留失效。
