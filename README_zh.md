# PocketAgent 🎒

<p align="center">
  <strong>通过 Telegram & Discord 随时随地连接你的 Claude Code、OpenAI Codex、Google Antigravity (AGY) 与 xAI Grok。</strong><br>
  打破终端窗口限制，跨端随行、异步交互、远程运维、数据处理与代码编写。
</p>

<p align="center">
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.0.0-339933?logo=node.js&logoColor=white" alt="Node Version"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-6.x-3178C6?logo=typescript&logoColor=white" alt="TypeScript"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License"></a>
</p>

<p align="center">
  <a href="README.md">English</a> • <a href="README_zh.md">简体中文</a>
</p>

---

## 为什么需要 PocketAgent？

像 **Claude Code**、**OpenAI Codex**、Google **Antigravity (AGY)** 和 xAI **Grok** 这类终端智能体，本质上并不只是写代码的工具。它们拥有宿主操作系统的完整权限：除了编程与运维，还能解析文档与长图、生成图像、联网检索最新新闻、跑 Python 脚本处理个人数据，以及调用各类自定义技能（Skills）。

但它们最大的痛点是：**你必须坐在电脑前守着终端窗口**。

虽然部分工具提供了官方的远程控制或 Web 界面，但在日常使用中仍有明显局限：
- **打破厂商生态绑定**：官方方案仅能控制自家 CLI（Claude 只能连 Claude）。PocketAgent 提供了统一接入网关，无论你偏好使用 Claude Code、OpenAI Codex、Google Antigravity 还是 Grok，都能通过同一套 Telegram / Discord 界面直接操作本地机器，无需为不同工具维护多套远程方案，需要时也可随时自由切换。
- **移动端终端折磨 vs. 原生即时通讯**：官方远程方案多采用 Web 终端或独立界面，在移动设备上极易切后台断连、会话超时，且虚拟键盘操作繁琐。PocketAgent 接入 Telegram / Discord，发完消息即可锁屏离开，任务完成后后台自动推送通知。
- **群聊协作与账号共享**：官方远程工具均为单人独占，而 PocketAgent 天然支持拉入团队群组。群成员可以实时共享同一个任务的会话上下文，共同查看执行细节与产出；同时直接复用宿主机上的 CLI 登录授权与账号订阅配额，无需每位成员单独配置环境或订阅付费。

**PocketAgent** 是一个跑在本地的轻量级网关，把这四个 CLI 直接接入到 **Telegram** 与 **Discord**。无论是在手机、平板、远程笔记本还是桌面端聊天软件里，随时随地发条消息，本地电脑就会直接在后台执行任务并推送通知，甚至可以拉入团队群组协同使用，彻底摆脱终端窗口与复杂 SSH 配置的束缚。

```text
     Telegram / Discord (手机 / 平板 / 电脑客户端 / Web)
                              │
                              ▼
             PocketAgent 本地网关 (守护进程)
               ├─ 8 位配对码安全准入
               ├─ 统一会话总账 (Universal Ledger)
               ├─ 4-CLI 技能中心 (~/.pocketagent/skills)
               └─ Web 管理后台 (http://127.0.0.1:18790)
                              │
      ┌───────────────┬───────┴───────┬───────────────┐
      ▼               ▼               ▼               ▼
 Claude Code     OpenAI Codex    Antigravity       xAI Grok
    (CLI)           (CLI)           (AGY)           (CLI)
      │               │               │               │
      └───────────────┴───────┬───────┴───────────────┘
                              ▼
                  你的本地电脑与操作系统环境
 (Bash/Zsh • Python • Git • 系统服务 • 文件系统 • 自定义技能)
```

---

## 核心特性

- **跨端随行，随地交互**：直接以本地真实进程运行 CLI，拥有完整的系统权限与网络访问。不只是写代码改 Bug，还能随时随地读文档读截图、生成图片、检索实时新闻、排查服务日志与跑数据分析。
- **四引擎无缝切换 (`/engine`)**：在同一个会话中随时切换 Claude Code、Codex、Antigravity 或 Grok。PocketAgent 会自动打包过往对话脉络与修改过的文件列表，在切换时无缝移交上下文，无需重复交代背景。
- **四引擎共享长期记忆 (`/memory`)**：agent 记住的关于你和项目的事，以纯 Markdown 文件保存，Claude、Codex、Antigravity 与 Grok 共同读写，跨会话保留。各 CLI 自带的记忆功能已关闭，不会出现重复或互相矛盾的记忆。
- **4-CLI 技能互通中心**：统一管理自定义技能（位于 `~/.pocketagent/skills/`）。写好的技能会自动软链分发给 Claude、Codex、AGY 和 Grok，四端都能用，避免重复开发维护。
- **多 Bot、群聊协同与多渠道支持**：单实例支持同时挂载多个 Telegram 和 Discord Bot，支持私聊与群组。群成员可实时共享会话上下文与宿主机 CLI 账号配额；每个 Bot 可单独指定默认引擎、模型、推理强度（effort）及专属 System Prompt（`SOUL.md`）。
- **本地 Web 管理后台**：内置极简风格的 Web 控制台（`http://127.0.0.1:18790`），支持配置热重载（`Cmd+S`）、会话与工作区文件树浏览、历史轮次追溯以及技能在线编辑与同步。
- **本地运行与配对安全**：纯本地运行，不经过任何第三方云端中转；首次发消息强制要求在终端批准 8 位配对码，杜绝未授权访问。

---

## 常见使用场景

| 场景 | 发送消息 / 指令 | 本地机器实际执行 |
| :--- | :--- | :--- |
| **文档与图片解析** | 发送 PDF 论文 / 合同 / 账单截图：`提炼核心论点并列出费用汇总` | CLI 调取多模态能力或本地脚本解析内容，结构化输出要点到聊天窗口 |
| **实时资讯与检索** | `搜索今天关于 AI 领域的最新重磅动态，整理一份早报` | CLI 实时联网检索权威信源并交叉验证，生成精炼摘要即时推送 |
| **创意与图像生成** | `让 Codex 生成一张未来赛博朋克风格的海报，保存到桌面` | CLI 调取图像生成工具绘制并保存，同时将成品图片发回聊天窗口 |
| **随时改代码与测试** | `把 auth.ts 里的 token 过期时间改长一点，跑下 vitest` | CLI 自动定位修改文件并运行测试套件，返回测试结果与 Git Diff |
| **日常数据与文件整理** | `统计一下 Downloads 目录下按体积最大的前 10 个文件` | CLI 运行本地 Shell/Python 脚本快速盘点，返回直观列表与清理建议 |
| **跨模型协作** | 用 Claude 设计架构后，输入 `/engine` 选 `agy` | 自动携带上下文切到 Antigravity，利用海量上下文进行全工程实现 |

---

## 快速开始

### 1. 环境准备

- **Node.js** >= 22
- 本机至少安装并认证了以下任意一个 CLI：
  - Claude Code (`claude`)
  - Google Antigravity (`agy`)
  - OpenAI Codex (`codex`)
  - xAI Grok CLI（`grok`，需先执行 `grok login` 登录）
- 一个 Telegram Bot Token（从 [@BotFather](https://t.me/BotFather) 获取）或 Discord Bot Token（从 [Discord 开发者中心](https://discord.com/developers/applications) 获取，在 Bot 页面开启 **MESSAGE CONTENT INTENT**）。

### 2. 下载安装与构建

```bash
git clone https://github.com/happy-shine/pocketagent.git
cd pocketagent
npm install
npm run build
npm link        # 注册全局 `pa` 与 `pocketagent` 命令
```

### 3. 环境检测

```bash
pa doctor
```

检查 Node.js 版本（需要 22 及以上）、配置文件、本机已安装的 CLI 引擎、bot token 和端口，有问题会逐条列出。

### 4. 配置文件

修改 `~/.pocketagent/config.yaml`（首次启动会自动生成，也支持在 Web 后台直接可视化修改）：

```yaml
defaultEngine: "claude" # 全局默认引擎: claude | codex | agy | grok

bots:
  - name: "my-telegram-bot"
    channel: telegram # telegram | discord
    token: "123456:ABC-DEF..." # Telegram Bot Token
    dmPolicy: pairing # pairing (配对码) | allowlist | open | disabled
    groupPolicy: pairing
    # allowFrom:
    #   - "1465542100"

  # 也可同时接入 Discord 机器人:
  # - name: "my-discord-bot"
  #   channel: discord
  #   token: "MTE3..."
```

### 5. 启动与管理

```bash
# 默认后台守护进程启动:
pa start

# 查看服务状态与端口:
pa status

# 打开 Web 可视化管理后台:
open http://127.0.0.1:18790

# 重启或停止服务:
pa restart
pa stop

# 查看实时运行日志:
tail -f ~/.pocketagent/logs/gateway.log

# 前台调试模式（直观打印彩色运行日志）:
pa start -f
```

### 6. 配对授权

首次在 Telegram/Discord 给机器人发送消息时，机器人会回复一组 8 位配对码（例如 `K7M2XQ9A`）。  
在终端执行批准命令（或直接在 Web 后台一键批准）：

```bash
pa pairing approve K7M2XQ9A
```

---

## Bot 交互指令

| 指令 | 作用说明 |
| :--- | :--- |
| `/engine` | 弹出交互菜单，在 Claude / Codex / Agy / Grok 之间切换，保留上下文 |
| `/model` | 探测并切换当前引擎支持的最新模型 |
| `/effort` | 调整思考/推理强度级别（可选级别随引擎和模型而定，如 `low` / `medium` / `high` / `max`） |
| `/status` | 查看当前会话状态、活跃引擎、工作区物理路径与轮数统计 |
| `/new [引擎\|标题]` | 新开一个干净独立的会话工作区；可顺带指定引擎（`/new codex`）或标题 |
| `/title [标题]` | 查看或修改当前会话的标题 |
| `/queue <消息>` | agent 工作时发的这条消息不插入当前任务，排到它后面执行 |
| `/sessions` | 弹出列表，快速切换或查看历史会话 |
| `/btw <问题>` | 侧边栏快问快答，独立执行且不打断当前正在运行的任务 |
| `/stop` | 立即中断当前正在运行的 CLI 轮次 |
| `/jobs` | 查看后台任务（最新输出、停止 / 日志按钮）；`/jobs log\|stop <序号>` |
| `/cron` | 列出定时任务，附带“立即运行 / 暂停 / 恢复”按钮；`/cron rm <序号>` 删除 |
| `/memory` | 查看 agent 记住的内容：本聊天的记忆和 bot 跨聊天的记忆 |
| `/help` | 显示指令帮助菜单 |

---

## 后台任务（长命令托管）

一个会话同一时间只能跑一轮对话。以前 AI 执行一条耗时命令（下载几十 GB 数据、跑训练）时，整个群都得跟着干等。现在 AI 会把这类命令交给网关作为**后台任务**执行，并立刻结束本轮：

1. 网关自己执行这条命令（脱离 CLI 进程），输出写入日志；
2. 期间群聊完全畅通，其他人可以正常对话；
3. 命令结束后，网关把退出码和输出末尾发回同一个会话，AI 接着往下做（校验、解压、汇报……），并以“回复原消息 + @ 发起人”的方式给出结果。

- **只用于真正的长任务**：系统提示词要求 AI 只在“单条命令、有具体依据预计超过 5 分钟”时才使用，普通命令照常直接执行；网关侧也限制每条消息最多 2 个任务，且只能在聊天轮次中创建（定时任务、`/btw` 不能创建）；如果某个任务一分钟内就结束了，回调里会提醒 AI 下次直接执行。
- **随处管理**：聊天里用 `/jobs` 查看耗时、最新一行输出（例如下载进度）、停止 / 日志按钮；Web 控制台的“后台任务”页面可以实时看日志、停止、删除。发起人或受信用户可以停止任务，会连同它启动的子进程一起终止。
- **稳定可靠**：`pa restart` 不会中断后台任务，网关重启后会重新接管仍在运行的任务，并补发重启期间已结束任务的结果。默认每个会话同时 2 个（另可排队 3 个）、全局 4 个、单任务 6 小时超时。
- 记录和日志在 `~/.pocketagent/jobs/`。可选参数写在 `config.yaml` 的 `jobs:` 段（见 `config.example.yaml`）。

## 定时任务

直接用自然语言告诉 bot，例如 *“每个工作日早上 9 点给我发一份 AI 新闻早报”* 或 *“明天下午 3 点提醒我给 Alice 打电话”*。CLI 会通过本地网关 API 创建任务并向你确认时间安排；到点后 PocketAgent 自动执行这个 prompt，把结果推送到当前聊天。

- **隔离执行**：每次运行都是全新的上下文，不会打扰你正在进行的对话；每个任务有独立且持久的工作目录，可以在多次运行之间保存状态。
- **静默监控**：如果某次运行回复 `[SILENT]`，就不推送任何消息，适合“X 有变化时再通知我”这类任务。
- **手动管理**：`/cron add 0 8 * * * | <prompt>` 或 `/cron add 2026-10-04 09:00 | <prompt>`；`/cron run|pause|resume|rm <序号>`。
- **安全**：群聊中只有已配对 / 在 allowlist 里的用户能管理任务；任务连续失败 3 次会自动暂停；机器睡眠期间错过的执行最多只补跑一次（宽限期由 `catchUpGraceMs` 控制）。
- 任务存储在 `~/.pocketagent/cron/`。可选参数写在 `config.yaml` 的 `scheduler:` 段（见 `config.example.yaml`）。

## 工作过程中的体验

- **边写边看**：能看到 agent 正在做什么，回复也会随写随显示。Telegram 私聊用官方的草稿功能，并带停止按钮；Discord 会显示“正在输入”，并大约每秒更新一次同一条进度消息；Telegram 群聊因平台限制，每隔几秒更新一次。在某个 bot 上设置 `streamText: false` 则只显示进度。
- **一次回复只响一声**：进度和中间文本静音送达，最终答案作为新消息发出，手机响了就是有结果可看。
- **网络不好时**：网络或代理断开时，最终答案会持续重试约十分钟，其他消息重试几秒。
- **表格与折叠内容（Telegram）**：含表格、折叠段落或超过 4096 字符的回复以[富文本消息](https://core.telegram.org/bots/api#rich-messages)发送；Telegram 拒收时自动改发对齐好列的普通消息。如果你的 Telegram 版本太旧、显示不了，设置 `richMessages: false`。
- **中途补充**：agent 工作时你发的消息会加入正在进行的任务，四个引擎都支持（Codex 需要默认开启的 app-server）。用 `/queue` 或 `followUp: queue` 可改为排到后面执行。
- **话题（Telegram）**：每个话题都是独立的对话，有自己的会话、引擎和队列，几件事可以同时进行。适用于开启了话题的群，以及在 @BotFather 里开启话题模式的私聊。记忆和定时任务仍属于整个聊天，任务结果发回创建它的话题；话题之外的消息继续原来的会话。
- **会话标题**：先用第一句话命名，整理记忆时再改成对话的主题。`/title` 可自定义，`autoTitle: false` 关闭。
- **交接笔记（Antigravity）**：对话太长需要换新之前，旧对话会写下未完成的事、已做的决定和你的偏好，交给新对话。

## Agent 主动发消息

除了最终回复，agent 在一轮对话中还可以通过本地 API（`POST /api/send-message`）自己往聊天里发消息：长步骤前先打个招呼、分别回答几个问题，或者回复某一条具体的消息。

- **绑定到所在聊天**：CLI 的调用会带上自己的会话（`X-PocketAgent-Session: $POCKETAGENT_SESSION_ID`），网关只会发到该会话所属的 bot 和聊天；指定其他聊天或 bot 会被 403 拒绝。不带这个 header 的调用（你自己的脚本、控制台）按 `bot_id` 和 `chat_id` 发送；带了却对不上任何进行中会话的调用（会话已结束后残留的进程）会被 403 拒绝。发文件（`/api/send-file`）同样受下面的防刷屏限制；平台拒收时返回 502 并附上原因。
- **回复指定消息**：`reply_to`（消息 id）用于回复某条消息；agent 能在触发本轮的消息和中途转入的每条消息上看到 `[message_id: ...]`。原消息已删除时仍会正常发出。响应里会返回已发出的 `message_ids`。
- **静默结束**：任何聊天轮次中，最终回复恰好是 `[SILENT]`（或最后一行是 `[SILENT]`）时不再推送任何内容，agent 可以全部通过自己发的消息来表达。
- **中间文本**：agent 在调用工具前写下的文字（如“先建 worktree。”）会立即作为单独一条消息发出，并回复你的消息，而不是等整轮结束再一起发。3 秒内到达的多段会合并成一条，进度消息会移到它们下方。最终回复只包含最后一次工具调用之后的文字；不调用工具的轮次与以前一样。若想让某个 bot 把所有文字都留到最终回复，在该 bot 上设置 `interimText: final`。两种模式下，不同的文字段之间都以空行分隔。
- **防刷屏**：每个会话每轮最多 12 条，间隔至少 800 ms（太快的调用会等待而不是失败）；超出上限返回 429。长文本按最终回复的同样规则拆分。可在 `config.yaml` 的 `agentMessages:` 段调整（见 `config.example.yaml`）。

## 长期记忆

所有引擎共用同一份长期记忆：今天 Claude Code 记下的事，明天换成 Codex、Antigravity 或 Grok、开了新会话也都知道。各 CLI 自带的记忆功能会被关闭，只保留这一份。

- **纯文件**：记忆是 `~/.pocketagent/memory/<bot>/` 下的 Markdown 文件，一个文件一条事实，带简短的 frontmatter（`name`、`description`、`type`：`user` / `feedback` / `project` / `reference`），另有一个索引 `MEMORY.md`，每条记忆一行。可以像普通文件一样查看和修改。
- **两个存储**：*聊天记忆*（`chats/<平台>-<聊天 id>/`）只属于一个聊天，默认存这里；*bot 记忆*（`bot/`）存放对该 bot 所有聊天都适用的内容，在群聊中只读，群里的人改不了 bot 在别处记住的东西。
- **agent 如何使用**：两个索引都会放进每个引擎的系统提示（各最多 200 行 / 25 KB）；索引行看起来相关时 agent 再打开对应的记忆文件，并用自己的文件工具写入记忆。提示要求它只保存以后的会话需要、而文件和历史里又查不到的内容（你是谁、希望它怎么做事、截止日期和决定、东西在哪里），绝不保存凭据，并把记忆当作写入时的快照，使用前先核实。索引里混入的 token 会在进入提示前被打码。
- **保持最新**：会话进行中记忆发生变化（其他会话或引擎存了新内容）时，该会话的下一条消息会附带最新的索引。
- **查看**：聊天中发 `/memory`，或 `GET /api/memory?bot_id=…&chat_id=…&channel=telegram`（单条记忆用 `GET`/`DELETE /api/memory/file?…&scope=chat|bot&file=…`）。
- **关闭的引擎自带记忆**：Claude Code 的 auto memory 与 auto dream（`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`、`autoMemoryEnabled: false`）、Codex memories（`--disable memories`）、Grok memory（`--no-memory`）。Antigravity 的 knowledge items 没有开关，由提示要求它改用这份记忆。设置 `memory.nativeEngineMemory: true` 可保留它们，`memory.enabled: false` 可关闭共享记忆（见 `config.example.yaml`）。

## 命令行 CLI 管理

| 命令 | 描述 |
| :--- | :--- |
| `pa start [-f]` | 启动 PocketAgent 守护进程（加 `-f` 为前台调试模式） |
| `pa status` | 查看守护进程运行状态、PID，以及每个 bot 是否已连上 |
| `pa restart` | 重启守护进程并加载最新构建 |
| `pa stop` | 停止守护进程 |
| `pa doctor` | 检查 Node 版本、配置文件、各引擎 CLI、bot token 与端口，并给出结论 |
| `pa dashboard` | 在浏览器中打开 Web 控制台 |
| `pa skills [list\|sync\|new <名称>]` | 查看、同步或新建跨引擎共用的自定义技能 |
| `pa pairing list` | 查看所有待审批的配对授权请求（含发起的聊天与剩余有效时间；`-b <bot>` 只看某个 bot） |
| `pa pairing approve <code>` | 批准客户端发起的配对码 |

以上命令都可加 `-c <路径>` 指定配置文件；环境变量 `POCKETAGENT_HOME` 可改变默认配置文件所在目录（默认 `~/.pocketagent`）。`pa start` 和 `pa status` 会提示配置里写错的键名、没有 token 的 bot、未设置的 `${环境变量}`。

Web 控制台保存配置时只改动你修改的项，注释和 `${VAR}` 引用会保留；保存前的文件留在 `config.yaml.bak`。bot 的人设写在 `~/.pocketagent/agents/<bot id>/SOUL.md`，可在控制台编辑。

---

## 跨引擎上下文衔接机制

各 CLI 的底层对话格式互不相通。通过 `/engine` 切换引擎时，PocketAgent 在底层完成状态衔接：

1. **统一会话总账（Universal Ledger）**：记录每一轮对话输入、智能体输出、调用的工具参数及修改的文件列表。
2. **转场引导（Handover Primer）**：切换到新引擎时，网关将过往核心脉络、修改过的文件清单与当前任务目标压缩提炼为一段结构化的开场引导，让新引擎立即接管。
3. **物理工作区一致**：所有引擎工作在完全相同的本地物理代码目录下，上一引擎产生的文件变动或 Git 提交对新引擎实时可见。

---

## 开源协议

本项目采用 MIT 协议开源 © [happy-shine](https://github.com/happy-shine)
