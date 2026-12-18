# PocketAgent 🎒

<p align="center">
  <strong>Control Claude Code, OpenAI Codex, Google Antigravity (AGY), and xAI Grok via Telegram & Discord across any device.</strong><br>
  Break out of the terminal. Asynchronous interaction, remote DevOps, data automation, and coding from anywhere.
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

## Overview

Terminal agents like **Claude Code**, **OpenAI Codex**, Google **Antigravity (AGY)**, and xAI **Grok** are far more than mere code generators. With full host permissions, they can analyze documents and images, generate visual assets, search live web news, manage background services, execute Python data scripts, and invoke custom extension tools.

Their main drawback is that **they require you to stay at your desk in front of a terminal**.

While some tools offer official remote features or web interfaces, they come with practical trade-offs:
- **No vendor lock-in, freedom of choice**: Official remotes exclusively control their own CLI (Claude remote only controls Claude). PocketAgent provides a unified gateway: whether you prefer Claude Code, OpenAI Codex, Google Antigravity, or Grok, you can operate your local machine through the same familiar Telegram / Discord interface without juggling separate remote tools, and switch anytime if needed.
- **Mobile terminal friction vs. native messaging**: Official remote setups typically rely on web terminals or standalone interfaces, which frequently suffer from disconnects, session timeouts, and clumsy mobile virtual keyboards. PocketAgent delivers native Telegram and Discord messaging — send a task, lock your screen, and receive asynchronous push notifications upon completion.
- **Team collaboration & shared CLI accounts**: Official remote tools are strictly single-user. PocketAgent natively supports Telegram and Discord groups, allowing team members to collaborate within the same shared conversation context while pooling the host machine's authenticated CLI accounts and subscriptions without needing separate setups or extra seats.

**PocketAgent** is a lightweight local gateway daemon that bridges these four CLI agents directly to your chat clients. Whether you are on mobile, a tablet, a secondary laptop, or desktop chat, dispatch tasks directly to your machine without keeping a terminal open or configuring complex SSH tunnels.

```text
     Telegram / Discord (Mobile / Desktop / Web / Tablet)
                              │
                              ▼
             PocketAgent Gateway (Local Daemon)
               ├─ Pairing Code Security Gate
               ├─ Universal Conversation Ledger
               ├─ 4-CLI Skill Hub (~/.pocketagent/skills)
               └─ Web Dashboard (http://127.0.0.1:18790)
                              │
      ┌───────────────┬───────┴───────┬───────────────┐
      ▼               ▼               ▼               ▼
 Claude Code     OpenAI Codex    Antigravity       xAI Grok
    (CLI)           (CLI)           (AGY)           (CLI)
      │               │               │               │
      └───────────────┴───────┬───────┴───────────────┘
                              ▼
                   Your Local Computer & OS
 (Bash/Zsh • Python • Git • Services • File System • Skills)
```

---

## Features

- **Ubiquitous Terminal Access Across Devices**: Runs real CLI processes on your machine with native shell, git, and filesystem permissions. Beyond writing code, you can analyze documents and screenshots, generate images, search live news, inspect server logs, and review diffs from any chat client.
- **Mid-Conversation Engine Switching (`/engine`)**: Switch between Claude Code, OpenAI Codex, Antigravity, and Grok anytime within the same conversation. PocketAgent automatically extracts conversation history, modified files, and task goals to hand over context without losing track.
- **One Long-Term Memory for All Engines (`/memory`)**: What the agent learns about you and your projects is kept in plain Markdown files that Claude, Codex, Antigravity and Grok all read and write, across sessions. The CLIs' own memory features are turned off, so nothing is remembered twice or differently.
- **4-CLI Unified Skill Hub**: Manage custom extension skills centrally in `~/.pocketagent/skills/`. Skills are automatically symlinked across Claude, Codex, AGY, and Grok, eliminating the need to maintain separate tool definitions for each engine.
- **Multi-Bot, Group Collaboration & Multi-Channel**: Run multiple Telegram and Discord bots concurrently on a single gateway across DMs and group channels. Group members share conversation context and host CLI subscriptions; each bot can be configured with its own default engine, model, reasoning effort, and custom system prompt (`SOUL.md`).
- **Local Web Dashboard**: Built-in minimalist console at `http://127.0.0.1:18790` for live status monitoring, configuration hot reload (`Cmd+S`), workspace and file inspection, turn-by-turn dialogue logs, and online skill editing.
- **100% Local & Secure**: Operates strictly on your own hardware without third-party cloud intermediaries. New conversations require approving an 8-character pairing code in the terminal before gaining access.

---

## Use Cases

| Scenario | Message / Command | Local Machine Action |
| :--- | :--- | :--- |
| **Doc & Image Analysis** | Send a PDF paper / contract / receipt screenshot: `Summarize key findings and calculate total expenses` | CLI uses multimodal capabilities or local scripts to parse content and returns structured highlights |
| **Live Web & News Search** | `Search for today's top tech breakthroughs and compile a morning briefing` | CLI queries live web sources, aggregates coverage, and pushes a concise summary |
| **Creative & Image Generation** | `Ask Codex to generate a futuristic cyberpunk poster and save to desktop` | CLI invokes image generation tools to render the asset and sends the image back to chat |
| **Code Changes on the Go** | `Update auth token expiration to 2h in auth.ts and run vitest` | CLI edits the file, executes the test suite, and outputs the git diff and test status |
| **Data & File Organization** | `List top 10 largest files in ~/Downloads and suggest what to clean` | CLI runs a quick local Shell/Python script to audit disk usage and reports a breakdown |
| **Multi-Engine Workflow** | Draft architecture with Claude, then send `/engine` to switch to AGY | Automatically hands off context to Antigravity for implementation against a large codebase |

---

## Quick Start

### 1. Prerequisites

- **Node.js** >= 22
- At least one supported CLI installed:
  - Claude Code (`claude`)
  - Google Antigravity (`agy`)
  - OpenAI Codex (`codex`)
  - xAI Grok CLI (`grok`, logged in via `grok login`)
- A Telegram Bot Token from [@BotFather](https://t.me/BotFather) and/or a Discord Bot Token from [Discord Developer Portal](https://discord.com/developers/applications) (enable **MESSAGE CONTENT INTENT** under the Bot tab).

### 2. Installation

```bash
git clone https://github.com/happy-shine/pocketagent.git
cd pocketagent
npm install
npm run build
npm link        # Registers global `pa` and `pocketagent` commands
```

### 3. Check Environment

```bash
pa doctor
```

Checks your Node.js runtime and detects which CLI engines are installed on your machine.

### 4. Configuration

Edit `~/.pocketagent/config.yaml` (created automatically on first run, or edit in the Web Dashboard):

```yaml
defaultEngine: "claude" # claude | codex | agy | grok

bots:
  - name: "my-telegram-bot"
    channel: telegram # telegram | discord
    token: "123456:ABC-DEF..." # Telegram Bot Token
    dmPolicy: pairing # pairing | allowlist | open | disabled
    groupPolicy: pairing
    # allowFrom:
    #   - "1465542100"

  # Optional Discord bot:
  # - name: "my-discord-bot"
  #   channel: discord
  #   token: "MTE3..."
```

### 5. Service Management

```bash
# Start background daemon (default):
pa start

# Check status:
pa status

# Open Web Dashboard in browser:
open http://127.0.0.1:18790

# Restart or stop:
pa restart
pa stop

# View live background logs:
tail -f ~/.pocketagent/logs/gateway.log

# Run in foreground for debugging:
pa start -f
```

### 6. Device Pairing

When you first message the bot on Telegram or Discord, it will reply with an 8-character pairing code (e.g. `K7M2XQ9A`).  
Approve it in your terminal (or via the Web Dashboard):

```bash
pa pairing approve K7M2XQ9A
```

---

## Bot Commands

| Command | Description |
| :--- | :--- |
| `/engine` | Open interactive menu to switch active CLI engine with context handover |
| `/model` | Select available models for the current engine |
| `/effort` | Adjust reasoning effort; the levels on offer depend on the engine and model (e.g. `low`, `medium`, `high`, `max`) |
| `/status` | View active engine, model, current workspace path, and turn count |
| `/new [engine\|title]` | Start a new conversation in a fresh workspace, optionally on another engine (`/new codex`) or with a title |
| `/title [text]` | Show or change the current session's title |
| `/queue <message>` | Run this message after the current task instead of adding it to the task in progress |
| `/sessions` | List active sessions with inline buttons to switch or inspect |
| `/btw <question>` | Ask a quick side question without interrupting active tasks |
| `/stop` | Abort the current running CLI turn |
| `/cron` | List scheduled tasks with Run / Pause / Resume buttons; `/cron rm <n>` deletes one |
| `/jobs` | List background jobs with their latest output and Stop / Log buttons; `/jobs log\|stop <n>` |
| `/memory` | Show what the agent remembers about this chat and across the bot's chats |
| `/help` | Display command help |

---

## Background Jobs

A chat runs one turn at a time, so while the agent waits on a long command (a 40 GB download, a training run) the whole group waits with it. Instead, the agent hands such a command to the gateway as a **background job** and ends its turn right away:

1. The gateway runs the command itself, detached from the CLI, writing its output to a log.
2. The chat is free for everyone in the meantime.
3. When the command exits, the gateway sends the exit code and the end of the output back into the same conversation. The agent picks up where it left off (verify, extract, report...) and replies to the original message, @mentioning whoever asked.

- **Only for genuinely long work**: the system prompt tells the agent to use it only for a single command it expects to run for more than 5 minutes, based on concrete evidence. Normal commands still run directly. The gateway also allows at most 2 jobs per message, and only from a live chat turn (not from scheduled runs or `/btw`). A job that turns out to take under a minute is pointed out to the agent in the follow-up.
- **Manage them anywhere**: `/jobs` in chat (elapsed time, latest output line such as download progress, Stop / Log buttons), or the **Background Jobs** page of the dashboard (live log viewer, stop, delete). The requester or a trusted user can stop a job, which kills it with everything it started.
- **Robust**: jobs survive `pa restart`. The gateway reattaches to running ones and reports those that finished while it was down. Defaults: 2 running per chat (3 more queued), 4 overall, 6 h time limit.
- Records and logs live in `~/.pocketagent/jobs/`. Optional tuning goes in a `jobs:` block in `config.yaml` (see `config.example.yaml`).

## Scheduled Tasks

Ask the bot in plain words, e.g. *"every weekday at 9am send me a digest of the latest AI news"* or *"remind me tomorrow at 3pm to call Alice"*. The CLI creates the task through the local gateway API and confirms the schedule. When it is due, PocketAgent runs the prompt unattended and posts the result to the chat.

- **Isolated runs**: each run starts with a fresh context, so it doesn't touch your conversation. Every task has its own persistent working directory where it can keep state between runs.
- **Quiet monitoring**: if a run replies `[SILENT]`, nothing is posted. Useful for prompts like "tell me only when X changes".
- **Manual management**: `/cron add 0 8 * * * | <prompt>` or `/cron add 2026-10-04 09:00 | <prompt>`; `/cron run|pause|resume|rm <n>`.
- **Safety**: in group chats, only paired / allowlisted users can manage tasks. Tasks are paused after 3 consecutive failures. Runs missed while the machine was asleep are caught up at most once (within `catchUpGraceMs`).
- Tasks are stored in `~/.pocketagent/cron/`. Optional tuning goes in a `scheduler:` block in `config.yaml` (see `config.example.yaml`).

## While the Agent Works

- **Live replies**: you see what the agent is doing and its reply as it is written. Private Telegram chats use Telegram's own drafts, with a stop button; Discord shows the bot typing and updates one progress message about once a second; Telegram groups, which allow fewer updates, do so every few seconds. Set `streamText: false` on a bot to see progress only.
- **One sound per reply**: progress and interim text arrive silently. The final answer is a new message, so your phone rings when there is something to read.
- **Bad networks**: a final answer is tried again for about ten minutes when the network or proxy is down, other messages for a few seconds.
- **Tables and foldable sections (Telegram)**: replies with a table, a collapsible part or more than 4,096 characters are sent as [rich messages](https://core.telegram.org/bots/api#rich-messages). If Telegram refuses one, it goes out as a normal message with aligned columns. Set `richMessages: false` if your Telegram app is too old to show them.
- **Follow-ups**: a message you send while the agent works joins the running task, with all four engines (Codex needs its app-server, which is the default). `/queue` or `followUp: queue` runs it afterwards instead.
- **Topics (Telegram)**: each topic is a conversation of its own, with its own sessions, engine and queue, so several tasks run side by side. It works in groups with topics turned on and in private chats with topic mode enabled in @BotFather. Memory and scheduled tasks belong to the whole chat; a task's results go to the topic it was created in. Messages outside topics continue the chat's existing session.
- **Session titles**: a session is named after its first message, and renamed to what it is about when its memory is reviewed. `/title` sets your own; `autoTitle: false` turns this off.
- **Handover notes (Antigravity)**: before a conversation that has grown too long is replaced, it writes down open tasks, decisions and preferences for the next one.

## Agent Messages

Besides its final reply, the agent can post chat messages itself during a turn through the local API (`POST /api/send-message`): a heads-up before a long step, separate answers to separate questions, or a reply to one specific message.

- **Bound to its chat**: the CLI's calls carry its session (`X-PocketAgent-Session: $POCKETAGENT_SESSION_ID`), and the gateway sends to that session's bot and chat only. A call naming another chat or bot is refused with 403. Calls without the header (cron scripts, your own tools) work as before, naming `bot_id` and `chat_id`, and are logged with a warning.
- **Replies**: `reply_to` (a message id) answers a specific message; the agent sees `[message_id: ...]` on the message that started the turn and on every message relayed into it. It still sends if that message was deleted. The response lists the posted `message_ids`.
- **Silent endings**: in any chat turn, a final reply of exactly `[SILENT]` (or ending with a `[SILENT]` line) posts nothing more, so the agent can say everything through its own messages.
- **Interim text**: what the agent writes before a tool call ("Creating the worktree first.") is posted right away as its own message, replying to your message, instead of waiting for the end of the turn. Blocks arriving within 3 s are combined into one message, and the progress message moves below them. The final reply then holds only the text after the last tool call; turns without tool calls look as before. Set `interimText: final` on a bot to keep everything for the final reply instead. Either way, separate text blocks are separated by a blank line.
- **Anti-spam**: per session and turn, at most 12 messages, at least 800 ms apart (faster calls wait); beyond that the API answers 429. Long texts are split like final replies. Tune it in an `agentMessages:` block in `config.yaml` (see `config.example.yaml`).

## Long-Term Memory

The agent keeps one long-term memory that every engine shares: what Claude Code saves today, Codex, Antigravity and Grok know tomorrow, in new sessions too. The CLIs' own memory features are turned off so there is only one.

- **Plain files**: memories are Markdown files under `~/.pocketagent/memory/<bot>/`, one fact per file with a short frontmatter (`name`, `description`, `type`: `user`, `feedback`, `project` or `reference`), plus an index, `MEMORY.md`, with one line per memory. You can read and edit them like any other file.
- **Two stores**: *chat memory* (`chats/<platform>-<chat id>/`) is private to one chat and is where things go by default. *Bot memory* (`bot/`) holds what applies in all of the bot's chats; in group chats it is read-only, so a group cannot change what the bot remembers elsewhere.
- **How the agent uses it**: both indexes are part of every engine's system prompt (up to 200 lines / 25 KB each); the agent opens a memory file when its index line looks relevant and writes memories with its own file tools. It is told to save only what later sessions need and cannot get from the files or history (who you are, how you want it to work, deadlines and decisions, where things live), never credentials, and to treat a memory as a snapshot to check before relying on it. Tokens that slip into an index are redacted before it reaches a prompt.
- **Kept current**: when the memory changes while a conversation is open (another session or engine saved something), that conversation gets the new indexes with its next message.
- **Inspect it**: `/memory` in chat, or `GET /api/memory?bot_id=…&chat_id=…&channel=telegram` (`GET`/`DELETE /api/memory/file?…&scope=chat|bot&file=…` for one memory).
- **Engines' own memory, turned off**: Claude Code auto memory and auto dream (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`, `autoMemoryEnabled: false`), Codex memories (`--disable memories`), Grok memory (`--no-memory`). Antigravity has no switch for its knowledge items; the prompt tells it to use this memory instead. Set `memory.nativeEngineMemory: true` to leave them on, or `memory.enabled: false` to turn the shared memory off (see `config.example.yaml`).

## CLI Commands

| Command | Description |
| :--- | :--- |
| `pa start [-f]` | Start PocketAgent daemon (`-f` for foreground mode) |
| `pa status` | Check daemon status, PID, and whether each bot is connected |
| `pa restart` | Restart the background daemon |
| `pa stop` | Stop the daemon |
| `pa doctor` | Check Node version, config file, engine CLIs, bot tokens and the port, with a verdict |
| `pa dashboard` | Open the web dashboard in your browser |
| `pa skills [list\|sync\|new <name>]` | List, sync or create custom skills shared by all engines |
| `pa pairing list` | List pending pairing requests with their chat and time left (`-b <bot>` for one bot) |
| `pa pairing approve <code>` | Approve a pairing code |

Every command takes `-c <path>` for another config file; the `POCKETAGENT_HOME` environment variable moves the default config folder (`~/.pocketagent`). `pa start` and `pa status` point out misspelled settings, bots without a token and unset `${VARIABLES}` in the config.

Saving from the web dashboard changes only the settings you edited: comments and `${VAR}` references stay, and the previous file is kept as `config.yaml.bak`. A bot's persona lives in `~/.pocketagent/agents/<bot id>/SOUL.md` and can be edited in the dashboard.

---

## Context Handover Mechanism

Because different CLIs store conversation state in incompatible formats, PocketAgent coordinates transitions using three components:

1. **Universal Ledger**: Logs all prompts, assistant outputs, tool calls, and modified file paths in a unified local ledger.
2. **Handover Primer**: When switching to another engine, the gateway summarizes past context, modified files, and remaining goals into a structured primer prompt for the incoming engine.
3. **Shared Working Directory**: All engines work directly in the same local directory on disk. File changes, git commits, and artifacts produced by one engine are immediately available to the others.

---

## License

MIT © [happy-shine](https://github.com/happy-shine)
