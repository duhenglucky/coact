# Antigravity 接入指南

**Antigravity 发任务并验收，Codex CLI 和 Claude Code 并行开发。** 本指南面向 macOS。两个执行器都需要已安装并登录的 CLI。Codex CLI 可使用已有 ChatGPT 账号，无需给两个执行器安装 Coact 插件。

如果希望在 Codex 中指派 Antigravity 做任务，请看[双执行器并行开发](codex-quickstart.md#双执行器并行开发)。仅作为执行器无需执行下面的安装步骤。

## 1. 安装全局入口

从 [GitHub](https://github.com/duhenglucky/coact) 选择 **Code → Download ZIP** 并完整解压，或用 `git clone https://github.com/duhenglucky/coact.git` 下载。找到包含 `package.json`、`scripts` 和隐藏目录 `.agents` 的文件夹。下面两种方式**任选一种**。

### 复制给 Antigravity

在 Antigravity 打开刚下载的 **Coact 源码文件夹**，新建普通聊天，直接发送这段话。

```text
请帮我给当前用户安装 Coact，让 Antigravity 以后能在各项目中分派任务。
先确认当前项目的 package.json 名称为 coact，且存在 scripts/install-antigravity.mjs。
若打开的目录不对，请停下并提示我打开 Coact 源码根目录，不要猜测路径。

检查 Node.js 24+、npm、codex 和 claude 是否可用。条件满足后在项目根目录运行
npm run install:antigravity，保留其他 MCP、账号和模型配置。告诉我是否安装成功，
以及安装器返回的配置、Skill 和备份位置。若需要手动重新加载 MCP，请告诉我如何操作。
只做接入，不创建协作，不调用执行器开发，不开启完全访问。
```

### 手动安装

在 Coact 源码文件夹打开终端。先确认 `node --version` 为 v24 或更高，`codex --version` 和 `claude --version` 都能正常执行。分别启动 `codex`、`claude` 完成首次登录，再退出。无需 `npm install`。

```sh
npm run install:antigravity
```

看到 `"host": "antigravity"` 和 `"installed": true` 表示配置已写入。安装器备份已有 MCP 配置，合并 Coact 服务并安装 Skill。输出中的 `config`、`skill` 和 `backup` 给出实际位置。

## 2. 在聊天里确认接入

在 **Customizations → Installed → MCP Servers** 中重启 Coact，或重新打开 Antigravity。打开一个新建的空文件夹，例如 `coact-demo`，新建聊天并发送下面的检查指令。

```text
请列出当前聊天可用的 Coact 工具，调用 coact_observe({capabilities:true})，
确认 codex 和 claude-code 是否都可用。只检查接入，不创建任务，不启动执行器开发。
```

当前聊天应能调用 `coact_start`、`coact_observe`、`coact_wait`、`coact_control`、`coact_artifact` 和 `coact_review`。看到两个执行器均可用，说明它们已被识别。**只想完成接入，到这里即可。** 实际登录和模型访问还要通过真实任务确认。

## 3. 跑一次并行协作

在刚才的示例项目聊天中发送下面的任务。这一步会调用两个执行器，并在验收后写入四个文件。

```text
用 Coact 创建一项“双执行器并行验证”协作，你在当前聊天负责验收。
并行派发两个子任务，各自只能新建指定文件，用 Node 内置测试，不安装依赖。
1. Codex CLI 负责 greet.mjs 和 greet.test.mjs。导出 greet(name)，去除首尾空格，
   greet(' Coact ') 返回 'Hello, Coact!'，空白或非字符串抛出 TypeError。
2. Claude Code 负责 sum.mjs 和 sum.test.mjs。导出 sum(values)，对有限数值数组求和，
   空数组返回 0，非数组或含非有限数值抛出 TypeError。
两项均使用 execution_mode=coact_proxy，设置 max_parallel=2、background_review=false、delivery=apply。
持续跟进，逐项检查源码并独立运行各自测试，有问题退回修复。两项通过后，
运行 node --test greet.test.mjs sum.test.mjs，完成整体验收、集成和复验。
保存结论，给我协作链接、测试结果和文件位置。
```

让当前聊天继续跟进。点击返回的协作链接，或在 **Coact 源码目录**运行 `npm run web`，打开“双执行器并行验证”。网页应显示一项协作、两个子任务。检查各自的交接与独立验收，再确认整体集成成功。在 **示例项目**的终端复查。

```sh
node --test greet.test.mjs sum.test.mjs
```

以后可以在任意业务项目新建聊天，直接说“使用 Coact”，指定执行器、需求和验收条件。无需每个项目重新安装。

## 让两位执行器独立评议方案

在 Antigravity 中可以直接发送下面的需求。两个子任务各交一份讨论稿，由当前聊天汇总。

```text
用 Coact 组织一次方案评议。Codex CLI 只写 review-codex.md，
Claude Code 只写 review-claude.md。各自依据项目源码说明推荐方案、反例和兼容性风险。
两项都用 coact_proxy，max_parallel=2，background_review=false，delivery=patch。
你分别核对引用，独立运行两份文件的非空和章节检查，完成子任务与整体验收，
在当前聊天汇总共识、分歧和待决问题，返回补丁位置，不修改项目源码。
```

如果想由 Codex 主持、Antigravity 回答，请看[首轮讨论和多轮追问](usage.md#开发文档与讨论)。

## 排查

- **配置写入失败**　如果安装器报告 JSON 无效、同名服务或 Skill 冲突，先检查报错的配置，保留已有内容，解决冲突再重试。不要直接覆盖整份 MCP 配置。
- **已安装但工具不可见**　根据安装回执的 `config` 和 `skill` 找到实际文件。确认配置中有 `mcpServers.coact`，Skill 文件存在。IDE 可从 **MCP Servers → Manage MCP Servers** 重新加载，再开新聊天。
- **工具可见但执行器不可用**　在安装终端检查 `codex --version` 和 `claude --version`。修正命令搜索路径后，再运行 `npm run install:antigravity` 并重新加载。若模型请求报认证错误，分别打开对应 CLI 检查登录。
- **交付后没有继续**　Antigravity 由发起聊天负责验收。若对话已结束，在原项目新聊天提供协作 ID，明确要求恢复原协作并继续验收。不要重复派发。

参考 [Antigravity MCP 文档](https://antigravity.google/docs/mcp)和 [Skill 文档](https://antigravity.google/docs/skills)。

[三步快速上手](../QUICKSTART.md) · [Codex 接入指南](codex-quickstart.md) · [使用与维护](usage.md)
