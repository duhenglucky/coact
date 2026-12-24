# Coact

在 Codex 或 Antigravity 里发起任务，让本机的 Agent 分工开发。**发起对话的 Agent 是 Leader**，负责拆分、跟进、独立验收和交付。你可以在浏览器查看交接记录、检查成果和处理授权。

## Quickstart

**[三步跑通第一次协作](QUICKSTART.md)** · **[界面展示](#界面展示)** · **[更新与重启](QUICKSTART.md#更新与重启)**

只想让应用帮你安装时，直接选择对应的接入指南。

| 从哪里发任务 | 独立接入指南 | 首次协作示例 |
| --- | --- | --- |
| Codex | [Codex 接入指南](docs/codex-quickstart.md) · [复制安装指令](docs/codex-quickstart.md#复制给-codex) | [让 Claude Code 开发，Codex 验收](QUICKSTART.md#codex) |
| Antigravity | [Antigravity 接入指南](docs/antigravity-quickstart.md) · [复制安装指令](docs/antigravity-quickstart.md#复制给-antigravity) | [让 Codex CLI 和 Claude Code 并行开发](QUICKSTART.md#antigravity) |

[让 Codex 同时指挥 Antigravity 和 Claude Code](docs/codex-quickstart.md#双执行器并行开发)。已有 Codex 插件的用户更新后即可使用，Antigravity 执行任务需要本机 `agy`。

### 在终端安装

以下步骤面向 **macOS、Node.js 24+ 和 npm**。两个示例都需要已登录的 `codex` 和 `claude` 命令。Codex CLI 可使用已有 ChatGPT 账号。

```sh
git clone https://github.com/duhenglucky/coact.git
cd coact
```

也可以从 [GitHub](https://github.com/duhenglucky/coact) 选择 **Code → Download ZIP**，完整解压后在含 `package.json` 的文件夹打开终端，跳过上面两行。无需 `npm install`。

只安装发起方，执行方无需另装插件。

- **Codex**　运行 `npm run install:codex`，再运行 `npm run check:codex`。看到 `"coact": "connected"` 后重新打开 Codex，在目标项目新建聊天，输入 `@coact` 并选中插件。
- **Antigravity**　运行 `npm run install:antigravity`。看到 `"installed": true` 后重新打开 Antigravity，在目标项目新建聊天，说“使用 Coact”。

第一次建议在空文件夹中发送上表的示例。任务启动后，在 Coact 目录运行 `npm run web` 打开[协作总览](http://127.0.0.1:59595/)，实际地址以命令输出为准。[如何核对交付](QUICKSTART.md#3-查看交付)

## 界面展示

以「给订单列表增加 CSV 导出」为例，Codex 拆出两个并行任务，Claude Code 处理 CSV 编码与转义，Antigravity 接入导出接口并校验权限。两边交付后，Codex 分别验收，再检查合并结果。以下截图均使用模拟数据。

在左侧「当前协作」选择任务，在同一页切换**协同现场、任务详情和项目设置**。右上角的齿轮菜单可打开项目设置或全局设置。

**任务详情**默认展示派单、接单、提交和验收等关键交互。展开某个阶段，就能看到每个子任务的交接记录。

![任务详情中，Codex 分派任务，Claude Code 确认接单，Antigravity 提交成果并请求验收](docs/images/handoff.png)

<details>
<summary>协同现场 · 查看改动文件与独立验收证据</summary>

左侧列出两个子任务和各自的验收条件。右侧可以逐项核对交付文件、独立验证证据和组合验收结论。

![协同现场展示 CSV 编码和订单接口的交付文件，以及 Codex 的三条验收结论](docs/images/live.png)

</details>

<details>
<summary>用量统计 · 按 Agent 和模型查看 Token 消耗与缓存命中率</summary>

本例只统计两个执行器上报的用量，未计入发起协作的 Codex 聊天。未上报的费用显示为「未知」。

![用量统计展示 Claude Code 和 Antigravity 的输入、输出与缓存命中率](docs/images/usage.png)

</details>

## 日常使用

打开 [全局设置](http://127.0.0.1:59595/?view=preferences) 可调整并发、快照、等待策略和项目验证环境，也可以更换配置目录。默认文件为 `~/.coact/config.json`。[所有配置项、推荐值和生效时间](docs/configuration.md)

接入一次后，直接在业务项目里发任务。下面是一条可以改写的需求。

> 使用 Coact，为导出功能补齐空数据处理和使用说明。先确认可修改的文件，再拆分互不冲突的子任务。由当前聊天持续跟进，读取源码并独立运行项目测试。发现问题就退回修复，通过后再集成，给我交接链接、测试结果和文件位置。

**只想讨论方案？** 让执行器把意见写入一个 Markdown 文件，指定 `delivery=patch`，由发起聊天核对内容和证据。原项目不会自动合入讨论稿。Antigravity 可在回复中提交正文，Coact 将它保存为约定的新文档。网页可查看回复和补交记录。[开发、文档与讨论的用法及追问示例](docs/usage.md#开发文档与讨论)

- **权限**　入门示例显式使用 `coact_proxy` 受控模式。Antigravity 执行任务仅支持原生模式，Claude Code 默认使用原生模式，需要项目已获“完全访问”授权。仅对可信项目在网页“项目设置”中开启，之后命令可按当前用户权限访问文件、网络和本机服务。关闭只影响后续命令。[执行模式与授权](docs/usage.md#执行方使用自己的工具)
- **跟进**　子任务没有单次执行时限。原聊天通过 `coact_wait` 等待交接，提交后由 Leader 检查冻结成果并保存结论。关闭聊天后记录仍保留，网页不会唤醒已结束的对话。[中断与接续](docs/usage.md#原聊天等待接手与收口) · [等待接手与另行交付](docs/usage.md#验收一直没有结束怎么办)
- **并行**　默认不限制子任务总数，最多同时执行 2 项。可以直接在聊天中指定并行数。执行者使用独立工作区，写入范围不得重叠，集成发现冲突会停下。[并发、快照与 pnpm 验证配置](docs/configuration.md)
- **数据和用量**　服务及记录保存在本机，执行器沿用各自的模型服务。用量统计取自 Coact 启动的会话，不含外部 Leader 聊天。`npm run service` 可查看数据目录，其中含私有日志和凭据，请勿整体分享。[统计口径](docs/usage.md#用量统计) · [渐进式读取](docs/usage.md#渐进式读取与协作成本)

## 文档与开发

| 你想了解什么 | 从这里开始 |
| --- | --- |
| 如何更新、排查连接或维护服务 | [更新与重启](QUICKSTART.md#更新与重启) · [接入排查](docs/plugin-integration.md) · [使用与维护](docs/usage.md) |
| 如何拆分、交接与验收 | [协作设计](design/README.md) · [五层验证](design/README.md#五层验证) · [能力边界](design/README.md#能力边界) |
| 如何调整并行度和验证环境 | [配置说明](docs/configuration.md) |
| 如何检查当前版本 | [验证与发布检查](docs/validation/README.md) · 在源码目录运行 `npm test` |
