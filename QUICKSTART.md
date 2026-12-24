# 三步跑通第一次 Coact 协作

已经装过？直接看[更新与重启](#更新与重启)。

选你想发任务的应用。**谁发起，谁负责验收。** 只给发起方装一次 Coact，执行方登录 CLI 后即可被调用。

| 从哪里发任务 | 谁写代码 | 想让应用帮你安装？ |
| --- | --- | --- |
| [Codex](#codex) | Claude Code | [复制给 Codex 的安装指令](docs/codex-quickstart.md#复制给-codex) |
| [Antigravity](#antigravity) | Codex CLI 和 Claude Code 并行 | [复制给 Antigravity 的安装指令](docs/antigravity-quickstart.md#复制给-antigravity) |

## 1. 下载并准备

在 macOS 终端运行以下命令。也可以从 [GitHub](https://github.com/duhenglucky/coact) 选择 **Code → Download ZIP**，完整解压后，在含 `package.json` 和 `scripts` 的文件夹打开终端，跳过这两行。

```sh
git clone https://github.com/duhenglucky/coact.git
cd coact
```

需要 [Node.js 24+ 和 npm](https://nodejs.org/)、[Codex CLI](https://github.com/openai/codex) 和 [Claude Code](https://code.claude.com/docs/en/overview)。首次使用两个 CLI 时，分别运行 `codex` 和 `claude`，登录后退出。Codex 可用 ChatGPT 账号登录。无需 `npm install`。

**保留这个终端**，下面的 `npm run` 都在这里执行。用 Finder 另建一个空文件夹 `coact-demo` 作为示例项目。示例会调用模型，验收通过后把文件写进这个文件夹。

## 2. 选一个应用安装并发任务

### Codex

```sh
npm run install:codex
npm run check:codex
```

看到 `"coact": "connected"` 后，重新打开 Codex，打开 `coact-demo`，新建聊天。输入 `@coact` 并选中 **Coact**，粘贴下面的任务。

```text
用 Coact 创建“问候函数”协作，交给本机 Claude Code 开发，你在当前聊天负责验收。
仅新建 hello.mjs 和 hello.test.mjs。导出 greet(name)，去除首尾空格，
greet(' Coact ') 返回 'Hello, Coact!'，空白或非字符串抛出 TypeError。
用 Node 内置测试覆盖以上行为，不安装依赖。验证命令为 node --test hello.test.mjs。
使用 execution_mode=coact_proxy、background_review=false、delivery=apply。
持续等待交付，检查源码并独立运行测试，有问题退回修复。通过后集成并复验，
保存验收结论，给我协作链接、测试结果和文件位置。
```

发送后直接到[第 3 步](#3-查看交付)。找不到插件时看 [Codex 接入指南](docs/codex-quickstart.md#排查)。

想同时派给两个执行器？[让 Codex 同时指挥 Antigravity 和 Claude Code](docs/codex-quickstart.md#双执行器并行开发)，按指南检查 `agy` 登录和项目权限，再复制并行任务。

### Antigravity

```sh
npm run install:antigravity
```

看到 `"installed": true` 后，重启 Antigravity，打开 `coact-demo`，新建聊天并粘贴下面的任务。无需另装 Codex 插件。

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

工具不可见时看 [Antigravity 接入指南](docs/antigravity-quickstart.md#排查)。

## 3. 查看交付

保持发起聊天运行，回到第 1 步的终端打开网页。

```sh
npm run web
```

在[协作总览](http://127.0.0.1:59595/)点击协作标题，再选子任务。实际地址以终端输出为准。若有待授权操作，先在“等待你决定”核对范围。示例使用受控模式，无需开启完全访问。

| 协作标题 | 网页应看到 | 在 `coact-demo` 中另开终端复查 |
| --- | --- | --- |
| 问候函数 | Claude Code 提交，Codex 验收 | `node --test hello.test.mjs` |
| 双执行器并行验证 | 一项协作、两条子任务交接，Antigravity 整体验收 | `node --test greet.test.mjs sum.test.mjs` |

**跑通的标志**是网页已有独立验收结论、集成成功，示例项目中能看到文件且测试通过。若聊天中断，复制协作 ID，在原项目新聊天要求“用 Coact 按这个 ID 恢复并继续验收，不要重新派发”。

以后在自己的项目里新建聊天，将示例换成实际需求即可。[使用与维护](docs/usage.md) · [返回 README](README.md)

### 只讨论方案，不修改项目

在已接入 Coact 的 Codex 聊天中粘贴下面的需求。示例沿用 Claude Code 的受控模式。

```text
用 Coact 请 Claude Code 评议当前项目的测试策略，使用 coact_proxy，delivery=patch。
只允许新建 test-strategy.md，写明现状、一个风险、一个反例及改进建议，引用实际文件。
你负责阅读讨论稿、核对引用，独立运行文件和章节检查，保存验收结论并给我补丁位置。
不要修改源码或自动合入项目。
```

当前需要交付讨论稿。只收到文字回复时，先检查交接记录和文件再决定下一步。[如何追问和排查未提交](docs/usage.md#开发文档与讨论)

## 可选设置

点击网页右上角齿轮，选择 **全局设置**，修改 **最大并发**，点击 **保存设置**。新协作默认并发 2，子任务总数不限。配置文件默认保存在 `~/.coact/config.json`。可在同一页更换配置目录，已有任务和授权不迁移。[查看各项含义与建议](docs/configuration.md)

## 更新与重启

**先看协作总览。** 如果有开发、验收、集成或清理正在执行，保留原聊天，等它们结束再重启。遇到 `update is waiting for active work to finish` 时，等空闲后重新运行 `npm run web`，无需取消或重派任务。

### 更新到新版

**1. 获取新代码。** 在 Coact 源码目录操作，保留你的业务项目和 Coact 数据目录。

- **Git 下载**　运行 `git status --short`。没有输出时执行 `git pull --ff-only`。有本地改动时先保存改动，避免直接覆盖。
- **ZIP 下载**　从 [GitHub](https://github.com/duhenglucky/coact) 重新下载 ZIP，解压到新文件夹，在新版 `package.json` 所在目录打开终端。

**2. 更新已安装的入口。** 两个都在用就分别执行。只更新源码或刷新网页，聊天里仍可能使用旧工具。

| 发起方 | 在新版 Coact 目录运行 | 让聊天加载新版 |
| --- | --- | --- |
| Codex | 先运行 `npm run install:codex`，再运行 `npm run check:codex` | 看到 `"coact": "connected"` 后彻底退出并重开 Codex，新建聊天选中 `@coact` |
| Antigravity | `npm run install:antigravity` | 看到 `"installed": true` 后，在 **Customizations → Installed → MCP Servers** 中重启 Coact，或重开应用，再新建聊天 |

**3. 打开网页并确认。** 在同一终端执行 `npm run web`，空闲的本机服务会按需切换到新版。新聊天中可发送“用 Coact 检查本机执行器是否可用，不要创建任务”。

### 只重启本机服务

如果只想重新打开网页，运行 `npm run web` 即可。确实需要重启服务时，在 Coact 目录逐行执行。

```sh
npm run service -- stop
npm run service
```

等第二条显示 `"running": false` 后，再执行下面两条。若服务拒绝停止，请等活动任务结束，不要强制结束进程。

```sh
npm run web
npm run service
```

看到 `"running": true` 后，按 `detail_url` 打开协作总览。重启保留历史记录。若聊天连接中断，重新加载上表中的入口，按原协作 ID 接续。
