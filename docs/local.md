# 开发环境与单机联调

## 1. 版本与启动

从同一份仓库的根目录运行。Node.js 取 24.x，npm 取 11.x。基线在 macOS arm64、Node.js 24.24.0、npm 11.17.0 上验证。依赖以 [package.json](../package.json) 和 [锁文件](../package-lock.json) 为准。[Web 应用](../frontend/README.md)使用独立的[前端锁文件](../frontend/package-lock.json)。

| 用途 | 固定版本或来源 | 使用方式 |
|---|---|---|
| 本地 EVM | Hardhat 3.1.7，Network Helpers 3.0.3 | 独立节点或进程内测试链 |
| Solidity | solc 0.8.30，OpenZeppelin Contracts 5.4.0 | `npm run compile` 使用 npm 中的编译器，目标 EVM Cancun |
| 链上交互 | ethers 6.15.0 | 签名、只读查询、交易和回执 |
| 网关 | Fastify 5.6.2，Node 24 自带 `node:sqlite` | SQLite 使用本地文件或测试内存库，无需外装数据库服务 |
| Web 应用 | React ^19.2.3，Vite ^7.3.1，TypeScript 5.9.3 | `frontend/` 单独构建，仅监听 `127.0.0.1`。钱包和账户服务使用根目录已有的 ethers、Fastify 和 Node 内置 SQLite |
| 模块与测试 | TypeScript 5.9.3，@types/node 24.10.1 | Node 直接运行可擦除类型的 TS，ESM 相对导入写全 `.ts`，测试使用 `node:test` |

**现在可以运行**的命令如下。第一次先执行 `npm ci`，运行 Web 应用前另执行 `npm --prefix frontend ci`。合约产物写入 `.build/chain/<相对源路径>/<合约名>.json`，包含 `abi` 和 `bytecode`。演示与自动测试无需钱包插件、全局 Hardhat、公共测试网或付费 API。

| 命令 | 核对结果 |
|---|---|
| `npm run types` | TypeScript 不报告类型错误 |
| `npm run compile` | 本地编译组合合约及测试合约，生成 `.build/chain/ApiVault.sol/ApiVault.json` |
| `npm test -- B` | 一个人的测试。换成其他字母即可。`npm test -- A B` 编译完整合约并执行两人的测试 |
| `npm run check` | 根目录类型检查、完整合约编译和 A 到 E 的模块测试。前端单独检查 |
| `npm run smoke` | 在回环地址的临时端口回放一笔请求，自动关闭端口 |
| `npm run chain` | 在独立终端启动本地链。在另一终端执行 `npm run check:chain`，应读到链 ID 31337 |
| `npm --prefix frontend run dev` | 启动 Web 应用及账户服务，监听 `http://127.0.0.1:5173/`，默认进入浏览器演示模式 |
| `npm --prefix frontend run start` | 运行 `frontend` 的 `check` 后，在 `127.0.0.1:4174` 提供构建后的页面和账户服务，不代理 C |
| `npm --prefix frontend run fixture` | 在 `127.0.0.1:3001` 回放固定样例，供前端验证六个 HTTP v1 接口 |
| `npm --prefix frontend run check` | 运行前端单测、类型检查并构建静态产物到 `frontend/dist/` |
| `npm --prefix frontend run test:chain` | 编译组合合约，使用临时链、临时账户和 C 的内存数据库，验证主钱包操作及关停网关后的提款 |

若本机找不到原生 EDR 扩展，检查 Node 版本、CPU 架构和 npm 是否跳过可选依赖。请用独立安装的 Node 24 运行 `npm ci`，避免在电脑之间复制 `node_modules`。若 8545 已占用，先确认监听者和链 ID，不要停止未知进程。每个人使用自己的本机链、运行目录和测试钱包。

## 2. 本机运行方式

Web 应用和 E 的内部实验台可独立运行。各服务只监听 `127.0.0.1`。下图展示各自需要的连接。

```mermaid
flowchart LR
  Web["Web 应用<br/>开发 5173 · 预览 4173"] -->|"演示模式"| Demo["浏览器本地账本"]
  Web -->|"/api"| Account["Web 账户与历史账单<br/>独立 SQLite"]
  Site["独立站点 4174"] -->|"/api"| Account
  Web -->|"样例回放"| Fixture["样例网关 3001"]
  Web -->|"/gateway 代理"| Gate["C 网关 3001<br/>独立 SQLite"]
  Web -->|"本机部署 · 用户确认"| Wallet["浏览器测试钱包"]
  Lab["E 内部实验台<br/>进程内导入 D"] -->|"HTTP v1"| Gate
  Lab -->|"钱包直接发交易"| Chain["Hardhat 8545<br/>A 金库和 B 退出逻辑"]
  Wallet -->|"核对快照和发送交易"| Chain
  Gate -->|"只读快照"| Chain
```

- **体验 Web 应用**　只需启动前端。演示数据保存在当前浏览器，模拟签认、结算和退出都不会发送链上交易。
- **验证账户同步**　同一站点用两个独立浏览器配置登录，核对「历史账单」和「登录设备」。默认账户库在 `.apivault/accounts.sqlite`。多台设备访问时按[共享站点步骤](../frontend/README.md#在多台设备上使用)部署同一个 HTTPS 入口。
- **回放样例**　另开终端运行 `npm --prefix frontend run fixture`，按[样例步骤](../frontend/README.md#用测试替身复跑)核对六个 HTTP 接口。样例网关和 C 默认都监听 3001，同一时间只启动一个。
- **运行内部实验**　E 通过接口取数并断言，不直接改链上存储或同伴的 SQLite。D 的两家服务商分别持有钱包及票据库。单方退出时，实验台和本地链继续运行。实验台可在 3000 提供内部状态和结果查询，Web 应用无需访问该端口。

### 连接本机网关

以下命令适用于已安装两份依赖的主分支。使用三个终端，均从仓库根目录运行。

**终端一**　编译组合合约并启动本地链，保持运行。

```sh
npm run compile
npm run chain
```

**终端二**　确认链 ID 为 31337，再部署并启动 C。每次部署使用全新的编号。下面两种方式任选其一。

要用自己的**本机测试钱包**操作页面，先将 `TEST_USER` 设置为这个账户的公开地址，格式为 `0x` 加 40 个十六进制字符。只用专门的测试账户。不要填写私钥。

```sh
npm run check:chain
npm --prefix frontend run deploy:wallet -- web-wallet-01 "$TEST_USER"
node gateway/main.ts web-wallet-01
```

这个 [Web 部署工具](../frontend/tools/deployWallet.mts)只连接 `127.0.0.1:8545`，为指定地址准备 100.00 测试代币和本机测试 ETH。部署人、会话和两家服务商使用节点自带的其他测试账户。部署时只写公开的 `runs/web-wallet-01/deployment.json`，不生成密钥文件。此目录只供 Web 与 C 联调，不传给 E。

按 A 的标准流程生成一组全新测试身份时使用以下命令。适合核对连接或后续内部联调，生成的随机用户通常与浏览器当前账户不同。

```sh
npm run check:chain
node chain/core/deploy.ts web-demo-01
node gateway/main.ts web-demo-01
```

**终端三**　若前端已经运行，可直接打开页面。

```sh
npm --prefix frontend run dev
```

在[本机控制台](http://127.0.0.1:5173/)打开「接入设置」，选择 `runs/<runId>/deployment.json` 或粘贴其公开内容，核对运行编号、用户和金库后连接。开发和预览服务器将 `/gateway` 前缀去掉后转发到 C，修改代理目标见[前端网关联调](../frontend/README.md#网关联调)。

刚部署时「金库管理」显示「未开通」，网关状态为 `UNAVAILABLE`，可用额度显示「—」。本轮测试主钱包须先调用 `approve` 授权金库，再调用 `open` 入金并指定会话地址。可在[浏览器钱包](../frontend/README.md#使用浏览器钱包)中分别确认这两笔交易。账户同步为 `OPEN` 后才能预留。

## 3. 交接文件与入口

主分支已有 A、B、C 和 Web 应用。下表 D、E 两行是联调约定，相应入口仍待合并。

`runId` 只使用英文字母、数字、下划线和短横线，长度 1～64。每次独立实验换一个新值。仅网关在同一次实验中重启时读回原目录。

| 负责人 | 交接点 | 调用人能依赖的行为 |
|---|---|---|
| A | `node chain/core/deploy.ts <runId>` | 在已有本地链部署两个合约，创建全新测试身份和运行目录。已存在的运行编号须拒绝覆盖。写好下述文件后退出，成功返回 0 |
| B | `chain/exit/VaultExit.sol` | 随组合合约一次部署，无单独进程。窗口由链上时间决定 |
| C | `node gateway/main.ts <runId>` | 校验部署信息，初始化或恢复自己的库，同步快照，监听 3001。GET 账户返回本轮 `runId` 与快照，链不可核实时拒绝放行 |
| D | `actors/index.ts` 导出 `createActors: CreateActors` | E 在同进程注入签名对象、公开部署、Gateway 客户端和数据目录。方法见 [v1 类型](../protocol/v1.ts) |
| E | `node lab/run.ts <caseId> <runId>` | 在已有 8545 节点上依次调 A、启动 C、导入 D，运行单个场景，落盘结果并回收自己启动的进程。成功返回 0，失败返回非 0 |

### A 写入，C、D、E 读取

- `runs/<runId>/deployment.json` 是公开的 [Manifest](../protocol/v1.ts)。格式例见 [样例的 manifest](../testing/v1.json)。记录实际链 ID、代币与金库地址、部署起始区块、用户、会话地址与两家固定服务商。`startBlock` 取本次部署所用的首个区块。C、E 对照实际链 ID、地址代码与运行编号，核对后才能接入。Web 应用接入时只使用这份公开文件。
- `runs/<runId>/keys.local.json` 仅用于本轮本机测试，四个字段为 `user`、`session`、`providerA`、`providerB`，值为对应临时钱包的 0x 私钥字符串。仅 A 的部署脚本创建，E 从中构造钱包并把所需签名能力传给 D。C 与 Web 应用均不读取此文件。禁止写入日志、合并请求、证据包或版本库。
- 部署完成时用户有 100.00 测试代币，即 10000 个最小单位，金库未入金，两商家代币余额为 0。由部署账号给发交易的本地测试地址准备测试 ETH。在自动化实验中，E 用本轮用户钱包执行 `approve` 与 `open`。A 的测试代币支持标准 ERC-20 调用及两位小数。
- C 在 `runs/<runId>/gateway/` 持久化，D 使用 `runs/<runId>/actors/`，E 写 `runs/<runId>/evidence/`。各自只写自己的目录。Web 应用不读写 `runs/<runId>/` 下的数据库或证据目录。测试替身永不使用正式运行目录。

## 4. 并行开发与联调条件

**五人同时开发，下面各项按依赖就绪情况启动。** 哪条路径能跑就先跑哪条，不必等 `BASIC` 通过或所有 PR 合并。E 可按第 5 节将组员的 PR 拉到本机试跑。联调发现问题后，由对应模块负责人修复并复测。

| 具备的条件 | 在一台电脑上做什么 | 核对结果 |
|---|---|---|
| 只有自己的模块 | 各人按个人计划完成实现和业务测试，运行自己的字母命令。B 用独立账本测冻结，E 用替身开发六个场景 | 记录实测和未验证项。替身结果标为 `fixture` |
| 任一对接口可用 | A 与 C 核对余额和水位快照，C 与 D 核对预留、签票和重试，A 与 B 核对清退和回滚 | 分别核对对应的[模块边界用例](acceptance.md)，只记录实际验证的部分 |
| Web 应用可运行 | 先体验演示和样例回放，部署合约并启动 C 后可接入本机网关 | 按[Web 应用验收](acceptance.md#web-应用验收)核对交互、接口与断线提示 |
| A、C、D 和 E 的单笔流程可用 | 用真实金库、网关和签票模块跑 `BASIC` | 入金 100 后预留 60、签票 45、支付 45，余额 55、水位 45、可接单 55 |
| 两家服务商和对应用例所需的接口可用 | 分别运行 S1 并发预留、S2 连续签票、S3 异步结算 | [S1 至 S3](acceptance.md) 有可复查的回执、快照和业务流水 |
| A 与 B 的组合合约和退出所需的签票、核账、实验脚本可用 | 分别从干净环境跑 S4A 和 S4B，无需先跑 S1 至 S3 | 两条路径各自核对清退和余额。S4B 备票后关停网关，确认离线仍能完成退出 |
| 全部模块已合并 | 由另一位组员从干净克隆复测同一提交上的 BASIC、S1、S2、S3、S4A、S4B 和 X1 至 X9 | 逐项按[验收用例](acceptance.md)核对实测与证据。修改后重新取证，定版后统一编写报告 |

**退出窗口按链上时间计算。** 冻结后仍保留 86400 秒的挑战窗口。本机测试可推进 Hardhat 区块时间，无需实际等一天。用交易所在区块的时间戳核对截止前一秒、截止时和截止后一秒的行为，遵守[接口协议](interfaces.md)。演示模式中的推进时间只修改浏览器本地偏移，不改变本地链时间。

每次合并后先执行 `npm ci` 和 `npm run check`，涉及 `frontend/` 改动时再执行 `npm --prefix frontend ci` 和 `npm --prefix frontend run check`。全量编译必不可少，独立编译不会刷新组合合约。新一轮实验重新部署并重建各自的业务状态，不通过单独回退区块来复用旧账本。

## 5. 从 GitHub 拉取组员的代码

### 直接验证已合并版本

E 可以单独克隆一份仓库用于联调，保留自己的 Fork 作为日常开发目录。这个独立副本把小组仓库命名为 `origin`。在同一个副本中使用以下命令。

```sh
git clone https://github.com/LiuHangyuWE/ai-api-settlement.git settlement-integration
cd settlement-integration
npm ci
npm run check
npm run smoke
```

以后从干净的工作区运行 `git switch main` 和 `git pull --ff-only origin main` 更新。按第 3 节使用已有入口，具备条件的用例可以直接运行。尚未合并的实现按下面的方法验证。

### 提前验证未合并的 PR

先在 GitHub 核对组员身份、PR 内容与提交号。下例假设要联合验证第 12、15 号 PR，执行时替换为实际编号。若在个人 Fork 的开发副本操作，将下面的 `origin` 换成 `upstream`。

```sh
git fetch origin main
git switch -c integration/pr-12-15 origin/main
git fetch origin pull/12/head
git merge --no-edit FETCH_HEAD
git fetch origin pull/15/head
git merge --no-edit FETCH_HEAD
git log -5 --oneline
npm ci
npm run check
npm run smoke
```

只试一个 PR 就省略另一组 fetch 和 merge。这个临时分支只留在本机，测试完成后用 `git switch main` 返回主分支。发生冲突可用 `git merge --abort` 取消本次合并，将冲突文件和提交号交给对应负责人处理。PR 有新提交时，从最新主分支另建临时分支并重新拉取。

记录本轮合并的 PR 编号和各自提交号，区分临时联调结果与主分支的最终证据。只使用本机生成的测试钱包和空账本，不需要其他组员的私钥、数据库或常驻服务。
