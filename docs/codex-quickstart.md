# Codex 接入指南

**Codex 发任务并验收，可单独指派 Claude Code，也可让它与 [Antigravity 并行开发](#双执行器并行开发)。** 本指南以 macOS 上的 Codex 桌面应用为例。安装插件需要 Codex CLI，执行任务需要已登录的 Claude Code CLI。无需给 Claude Code 安装插件或单独开聊天。

## 1. 安装插件

从 [GitHub](https://github.com/duhenglucky/coact) 选择 **Code → Download ZIP** 并完整解压，或用 `git clone https://github.com/duhenglucky/coact.git` 下载。找到包含 `package.json`、`scripts` 和隐藏目录 `.agents` 的文件夹。下面两种方式**任选一种**。

### 复制给 Codex

在 Codex 打开刚下载的 **Coact 源码文件夹**，新建普通聊天，直接发送这段话。此时还不用选 `@coact`。

```text
请帮我为当前用户安装 Coact 插件，让 Codex 能分派任务给本机 Claude Code。
先确认当前项目的 package.json 名称为 coact，且存在 scripts/install-codex.mjs。
如果目录不对，请提示我打开 Coact 源码根目录，不要猜路径。
检查 Node.js 24+、npm、codex plugin --help 和 claude --version。
条件满足后，在项目根目录依次执行 npm run install:codex 和 npm run check:codex。
请根据输出告诉我插件是否启用、MCP 是否连接、是否检测到 Claude Code，以及我接下来怎样加载插件。
只做安装和检查，不创建协作，不调用执行器开发，不改登录、模型或项目授权。
```

### 手动安装

在 Coact 源码文件夹打开终端。先确认 `node --version` 为 v24 或更高，`codex plugin --help` 和 `claude --version` 都能正常执行。分别启动 `codex`、`claude` 完成首次登录，再退出。无需 `npm install`。

```sh
npm run install:codex
npm run check:codex
```

第一条按本机路径生成插件配置，注册本地插件来源 `coact-local` 并安装 `coact@coact-local`。第二条检查插件与 MCP 连接，不会派发模型任务。成功时应看到 `"installed": true`、`"enabled": true` 和 `"coact": "connected"`。

## 2. 在聊天里确认接入

重新打开 Codex，打开一个新建的空文件夹，例如 `coact-demo`。新建聊天，输入 `@coact`，从候选项选中 **Coact**，然后发送下面的检查指令。

```text
请列出当前聊天可用的 Coact 工具，调用 coact_observe({capabilities:true})，
确认 claude-code 是否可用。只检查接入，不创建任务，不启动 Claude Code 开发。
```

当前聊天应能调用 `coact_start`、`coact_observe`、`coact_wait`、`coact_control`、`coact_artifact` 和 `coact_review`。看到 `claude-code` 可用，说明执行器已被识别。**只想完成接入，到这里即可。** 实际登录和模型访问还要通过真实任务确认。

## 3. 跑一次协作

在刚才的示例项目聊天中发送下面的任务。这一步会调用 Claude Code，并在验收后写入两个文件。

```text
用 Coact 创建“问候函数”协作，交给本机 Claude Code 开发，你在当前聊天负责验收。
仅新建 hello.mjs 和 hello.test.mjs。导出 greet(name)，去除首尾空格，
greet(' Coact ') 返回 'Hello, Coact!'，空白或非字符串抛出 TypeError。
用 Node 内置测试覆盖以上行为，不安装依赖。验证命令为 node --test hello.test.mjs。
使用 execution_mode=coact_proxy、background_review=false、delivery=apply。
持续等待交付，检查源码并独立运行测试，有问题退回修复。通过后集成并复验，
保存验收结论，给我协作链接、测试结果和文件位置。
```

让当前聊天继续跟进。点击返回的协作链接，或在 **Coact 源码目录**运行 `npm run web`，打开“问候函数”。确认 Claude Code 已提交、Codex 已独立验收且整体集成成功。再在 **示例项目**的终端复查。

```sh
node --test hello.test.mjs
```

以后直接在业务项目里新建聊天，选中 `@coact`，说明要做的功能、允许修改的文件和验收条件。无需每个项目重新安装。

## 双执行器并行开发

1. 在本机按 [Google 官方说明](https://antigravity.google/docs/getting-started/?tab=cli) 安装 Antigravity CLI。确认 `agy --version` 和 `claude --version` 可用。首次使用运行 `agy login`，并确认 Claude Code 已登录。仅作为执行器时，无需安装 Antigravity 的 Coact 插件。已有旧版 Coact 时先[更新并重启](../QUICKSTART.md#更新与重启)。
2. 在 Codex 打开一个可信的空项目。在 [Coact 网页](http://127.0.0.1:59595/) 的「Agent 接入」确认两项 CLI 可用。Antigravity 使用原生工具，需要你在「项目设置」为该项目开启「完全访问」。如果项目还未出现，可先派发。在「任务详情」或「等待你决定」点击「前往项目设置 · 完全访问」，核对项目路径，点击开关并确认风险。授权后任务会自动重新排队。开启后，执行器能以当前用户权限访问本机文件和网络，独立工作区只用于分离修改。
3. 在 Codex 选择 `@coact`，粘贴这段话。

```text
用 Coact 在当前项目创建一个协作，你是 Codex Leader，先检查两个执行器均可用。
max_parallel=2，background_review=false，delivery=patch。并行派发两个无依赖任务，均使用 native。
1. antigravity 只写 sum.mjs 和 sum.test.mjs，导出 sum(a,b)，测试正数与负数相加。
2. claude-code 只写 greet.mjs 和 greet.test.mjs，导出 greet(name)，测试 greet("Ada") 返回 "Hello, Ada!"。
使用 Node 内置测试，不安装依赖。缺少权限或登录时告诉我，不替换执行器。
持续跟进，在本聊天分别检查源码并独立运行测试，再组合运行 node --test sum.test.mjs greet.test.mjs。
保存验收结论，返回协作链接和补丁位置，不覆盖原项目。
```

成功后在同一个协作 ID 下应看到两条交接记录和整体验收结论。某一项失败时，保留另一项成果，按原协作 ID 排查。不要重新创建整个协作。

## 让 Antigravity 参与方案讨论

在 Codex 里明确要求 Antigravity 把意见写入指定的 Markdown 文件，并选择 `delivery=patch`。只指定一个新的 `.md` 或 `.txt` 文件时，Antigravity 可在正式提交中返回正文，由 Coact 在隔离工作区保存文件。缺少有效提交时会在原会话追问一次。若只看到了文字意见，先核实交付状态，避免重复派发。[复制首轮讨论、第二轮追问和排查指令](usage.md#开发文档与讨论)

## 排查

| 现象 | 先做什么 |
| --- | --- |
| `codex plugin` 无法识别 | 用 `command -v codex` 确认当前 CLI 路径，检查 [Codex CLI](https://github.com/openai/codex) 版本是否支持插件。更新后再安装。 |
| 提示缺少 `package.json` 或安装脚本 | 在下载的 Coact 根目录运行 `npm run`，确认有 `install:codex` 和 `check:codex`。 |
| 检查通过，聊天中仍找不到 `@coact` | 确认已重新打开应用并新建聊天。运行 `codex plugin list --marketplace coact-local --json` 核对插件是否启用。终端检查与聊天加载是两步。 |
| 找不到 Claude Code 或模型请求失败 | 在安装终端运行 `claude --version`，再启动 `claude` 检查登录。修复 CLI 路径后重新安装并加载插件。 |
| 提示需要完全访问 | 在协作的「等待你决定」中查看项目授权。Antigravity 只能使用原生模式。Claude Code 可在创建任务时明确选择 `coact_proxy`。 |
| 聊天中断，任务仍待验收 | 在原项目新聊天选中 Coact，提供协作 ID，要求恢复原协作并继续验收，避免重复派发。 |

[三步快速上手](../QUICKSTART.md) · [Antigravity 接入指南](antigravity-quickstart.md) · [维护与卸载](usage.md#卸载入口)
