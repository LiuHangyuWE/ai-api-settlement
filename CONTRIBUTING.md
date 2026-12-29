# 五人并行开发与合并

## 从同一版本出发

组员先 [Fork 小组仓库](https://github.com/LiuHangyuWE/ai-api-settlement/fork)，再克隆自己的副本。GitHub 上游称为 `upstream`，个人 Fork 称为 `origin`。以下以 C 为例，请把第一行中的 YOUR_USERNAME 替换为自己的 GitHub 用户名。

```sh
git clone https://github.com/YOUR_USERNAME/ai-api-settlement.git ai-api-settlement
cd ai-api-settlement
git remote add upstream https://github.com/LiuHangyuWE/ai-api-settlement.git
git switch -c c/reservations
npm ci
npm test -- C
```

首次认领以组长分配的字母为准。在自己的分支实现，按可测试的功能提交。需要其他人的最新实现时，先提交本地改动，再同步上游已合并版本。

```sh
git fetch upstream
git merge upstream/main
npm ci
npm run check
git status --short
git diff --stat upstream/main...HEAD
git push -u origin c/reservations
```

向 [小组仓库的 main 分支](https://github.com/LiuHangyuWE/ai-api-settlement/pulls) 发起 Pull Request。组长 LiuHangyuWE 核对作者是否为组员、评审改动并决定是否合并。若只需提前联调，可在独立的本地临时分支合入同伴的提交，自测结束后回到自己的分支。正式提交只包含自己负责的改动。

## 允许独立改变的部分

| 组员 | 日常修改范围 | 交接时由谁校验 |
|---|---|---|
| A | `chain/core/`，含部署脚本、测试代币与测试 | B 核对内部调用，C 核对快照，E 核对部署文件 |
| B | `chain/exit/`，含测试专用账本 | A 核对资金变更与回滚，E 核对退出回执 |
| C | `gateway/`，含本库迁移和网关测试 | D 用 HTTP 客户端验证重试，E 验证启动和停机 |
| D | `actors/`，含本地票据库和模块测试 | C 核对签名、增量及摘要，E 验证独立持票 |
| E | `lab/`，含脚本、状态采集和脱敏结果索引 | 另一名组员用干净副本复跑 |

共享文件包括根配置、锁文件、`chain/shared/`、`chain/ApiVault.sol`、`protocol/`、`testing/`、`tools/` 和 `docs/`。组长负责合并共享改动。若需要改变字段、方法、依赖或跨模块行为，先用一份小 PR 写清现状、改动后的样例及受影响的调用方。由提供方和使用方核对后，同步更新共享类型、基线和文档，再让各实现跟进。不要在五条业务分支分别改同一份锁文件。

组长负责 [Web 应用](frontend/README.md) 的设计与维护，使用 `frontend/` 下的独立锁文件。前端通过 HTTP v1 接入 C，E 在 `lab/` 维护内部自动化用例和证据导出。两者独立运行。前端改动另跑 `npm --prefix frontend run check`，涉及共享协议时按上述流程协调。

## 每次交付的最小内容

1. 提交实现和同目录可执行测试。写清运行命令、用例编号、预期和实际结果，列出真实模块及使用的替身。
2. 涉及资金时说明发起人、前后余额或水位、重试与失败后的状态。缺依赖时写明尚未验证的部分。
3. 需要保留的证据放在自己目录的 `evidence/<用例编号>/` 中，或在 PR 中提供可复现日志。仅提交脱敏的小文件。运行目录、数据库、依赖、构建产物、真实密钥和本地路径留在本机。
4. 各模块独立测试通过即可提 PR，由组长审核合并。A 与 C、C 与 D、A 与 B 各自有可用接口就直接核对。E 可随时[拉取未合并的 PR](docs/local.md#5-从-github-拉取组员的代码)在本机联调。各人修复本模块问题，合并后由 E 在同一提交上跑全链路，并请另一位组员从干净副本复测。

个人阶段只记录实现中的实际取舍和验证依据，报告定稿留到全组集成之后。
