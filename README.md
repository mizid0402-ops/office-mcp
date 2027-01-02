# 办公室（Multi-Agent Office）：多模型协作的可视化窗口

让 Claude Code、Codex、Gemini 等多个 AI 分工、开会、互相审查，过程显示在同一个窗口里。在这些工具中说「打开办公室」，即可查看各模型的任务、回答和待决定的问题。

![办公室演示](docs/office-demo.webp)

[下载高清视频](docs/office-demo.mp4?raw=true)

**English**: A local multi-agent dashboard and MCP server for Claude Code, OpenAI Codex and Google Gemini (Antigravity). Watch what each model is doing, answer the decisions that need you, hold multi-model meetings, and add DeepSeek, GLM, Kimi, MiniMax, Qwen or OpenRouter with a daily spending limit. Windows first; the interface is in Chinese. Not related to Microsoft Office.

## 用途

- **查看分工过程**：每个模型接到什么任务、回答了什么、改了哪些文件，可以随时插话和停止。
- **集中处理决定**：需要用户决定的问题放在「待决定」，附带各选项的后果。
- **多模型会议**：把任务转为会议，各模型看得到彼此的回答，讨论 1–5 轮，达成共识即停。
- **独立副本写代码**：模型在项目副本中修改，检查后再写入项目，可以撤回。
- **接入更多模型**：DeepSeek、智谱 GLM、Kimi、MiniMax、千问等，每家单独设置每日费用上限。
- **多工具共用**：Claude Code、Codex、Antigravity 连接同一个办公室，任务和记录共用。

## 安装

适用于 Windows 10 / 11。需要 [Node.js](https://nodejs.org) 22.13 或更高版本和 Git，以及 Claude Code、Codex、Antigravity 中的至少一个。

```powershell
git clone https://github.com/mizid0402-ops/multi-agent-office.git "$env:USERPROFILE\office"
cd "$env:USERPROFILE\office"
npm.cmd ci
npm.cmd run build
```

然后注册到正在使用的工具：

**Claude Code**

```powershell
$App = "$env:USERPROFILE\office"
claude.cmd mcp add --scope user office -- node "$App\dist\server\index.js" --data-dir "$App\.office-data" --components "conference,steward,providers"
```

**Codex**

```powershell
$App = "$env:USERPROFILE\office"
codex.cmd mcp add office -- node "$App\dist\server\index.js" --data-dir "$App\.office-data" --components "conference,steward,providers"
```

**Antigravity**：在 `%USERPROFILE%\.gemini\config\mcp_config.json` 的 `mcpServers` 中加入以下内容，并把路径换成实际的绝对路径：

```json
"office": {
  "command": "node",
  "args": [
    "C:\\Users\\<用户名>\\office\\dist\\server\\index.js",
    "--data-dir", "C:\\Users\\<用户名>\\office\\.office-data",
    "--components", "conference,steward,providers"
  ]
}
```

最后把 `skills/office` 文件夹复制到所用工具的 skills 目录，新建对话并发送「打开办公室」。默认模型的分工由 [multi-model](https://github.com/mizid0402-ops/my-skills/tree/main/multi-model) 负责，需要另外安装。

## 支持的模型

| | 模型 | 使用方式 |
| --- | --- | --- |
| 基础版 | Claude、GPT、Gemini | 仅支持月付会员，不需要 API Key |
| 开启「供应商」后 | DeepSeek、智谱 GLM、Kimi、MiniMax、千问、硅基流动、OpenRouter 和自定义地址 | 使用 API Key，按量计费 |

Gemini 可通过 Antigravity CLI（`agy.exe`）直接调用，也支持在会议室与一键接手中作为席位和主控。

## 组件

窗口始终开启，其余在「⋯ → 组件」中开关。上面的安装命令会在首次运行时全部开启。

- **窗口**：任务、待决定、待看、模型库。
- **会议**：把任务转为多方会谈。
- **供应商**：接入 Claude、GPT、Gemini 以外的模型。
- **工作管家**：统一查看定论和报告。

开关后在新对话中生效。组件接口见 [docs/components.md](docs/components.md)。

## 会议

任务的一轮结束后，点击任务页的「转为会议」，选择参与的模型和轮数。结束后可以把结论交给任一模型继续执行。

参与的模型可以在独立副本中修改代码。达成共识后，按以下规则写入项目：

| 改动 | 处理方式 |
| --- | --- |
| 不超过 3 个文件、80 行，且另一个模型看过这一版并表示一致 | 自动写入项目 |
| 同上，但含会自动执行的脚本或配置 | 由另一个模型单独审查，通过后自动写入 |
| 超过上限，有删除、二进制文件或冲突，或涉及密钥、`package.json` 等受保护文件 | 留在「待采纳」，由用户决定 |

在「会议结果」中可以撤回。需要关闭自动写入时，把 `~/.config/multi-model/settings.json` 中的 `conference.auto_apply_small` 设为 `false`。

## 接入供应商

1. 在「组件」中开启「供应商」。
2. 在「模型库 → 添加」中选择供应商，并填写 API Key；也可以从 CC Switch 导入。
3. 在「模型」下拉菜单中选择可用模型。菜单列出该公司最新的三款，不足三款时全部列出。

读取模型时会一并读取上下文长度和单次最大输出，供主控选择模型和派活时使用。数据依次来自供应商的模型列表、公开目录 [models.dev](https://models.dev) 和厂商官方说明，查不到的标为未知。模型列表每天更新一次，新模型不会自动选中。

API Key 由 Windows 加密保存在本机，不写入对话和任务记录。任务内容和模型读取的代码会发送给所选供应商。

请通过修改每日上限控制 API 计费。默认每家每日 ¥10，达到后停止使用该供应商，不会自动换用其他供应商。单次输出也不超过今日剩余金额；使用 OpenCode 时，金额在模型每答完一步后更新，最后一步可能略超上限。金额按公开单价估算，以供应商账单为准。

### 运行程序

供应商模型通过本机程序读写文件，由「模型库 → 运行程序」中的 OpenCode 开关决定：

| 情况 | 使用的程序 |
| --- | --- |
| 开关打开 | OpenCode（1.x 或 2.x） |
| 开关关闭或未安装，主控是 Claude Code | Claude Code |
| 开关关闭或未安装，主控是 Codex CLI | Codex |
| 开关关闭或未安装，主控是其他工具 | 本机已有的 Claude Code 或 Codex |

点击「安装」会运行 `npm install -g opencode-ai@1`，完成后开关自动打开。已安装的 OpenCode 默认打开。每次派活单独启动一个程序，使用单独的设置，不影响您自己的登录和设置，也不占用会员额度。

Windows 上的 Codex 无法限制模型读取副本以外的文件，因此改用本机的 Claude Code，未安装时需要安装 OpenCode。

Codex 仅支持 Responses 格式的接口。列表中的七家供应商都提供该格式；自定义地址在 Codex 下改用本机的 Claude Code，两者都不可用时需要安装 OpenCode。

### 供应商模型写代码

- 模型在项目的独立副本中工作，不直接修改原项目。副本包含未提交的改动，不包含未纳入 git 的密钥文件（如 `.env`）。项目须在 git 仓库中，且至少有一次提交。
- 主控可以限定修改范围，范围外的改动不会被采用。
- 使用 OpenCode 和 Claude Code 时，模型不能运行命令；使用 Codex 时，可以在没有网络的沙箱中运行命令。主控检查、测试后再合入项目；未通过时可让同一模型继续修改。
- 任务页可以查看改动，也可以随时停止。
- 副本在 7 天没有使用后清理，改动仍保留在任务记录中。

## 开关模型

模型库中的 Claude、GPT 和每家供应商各有一个开关，默认开启。关闭后，主控不再向这家派活；正在运行的任务会完成，已答完的任务仍可继续追问。

Claude 和 GPT 的开关保存在 multi-model 的设置文件夹（`~/.config/multi-model/switches.json`），由派活脚本检查。没有这个文件时全部开启。

## 与 multi-model 的关系

[multi-model](https://github.com/mizid0402-ops/my-skills/tree/main/multi-model) 是分工用的 skill，自带默认模型池（Claude、GPT、Gemini），不依赖办公室也能使用。

在办公室里工作时，主控还能看到模型库中额外添加的供应商模型，与默认模型池一起比较后自行选择。供应商模型只存在于办公室，不写入 multi-model；关闭「供应商」或不使用办公室时，multi-model 仍使用默认模型池。

| | 默认模型池 | 供应商模型 |
| --- | --- | --- |
| 由谁提供 | multi-model | 办公室的模型库 |
| 派活方式 | multi-model 的派活脚本 | `office_dispatch` |
| 费用 | 会员额度 | API 按量计费 |

两种方式的过程、插话、停止和会议都显示在同一个任务中。

## 在 Windows 上常驻

办公室平时由第一个用到它的工具在后台打开，12 小时没人用就退出。要让它登录后一直开着，用 `tools/windows-service.mjs`；不加 `--apply` 时只预演，不做改动：

| 命令 | 作用 |
| --- | --- |
| `node tools/windows-service.mjs install` | 注册计划任务：登录时启动，意外退出后 5 分钟内重新打开 |
| `node tools/windows-service.mjs uninstall` | 删除计划任务并关闭办公室 |
| `node tools/windows-service.mjs upgrade` | 先构建新版本，再关闭、切换、重新打开；原版本留在 `dist.prev`。需要先在程序文件夹运行 `npm.cmd ci` 装好构建工具 |
| `node tools/windows-service.mjs sync` | 让 Claude Code、Codex、Antigravity 使用同一个办公室；Antigravity 需要用 `--antigravity-dir` 写明插件所在的文件夹 |

- 按上面的步骤安装时，每条命令都要加上 `--data-dir "$env:USERPROFILE\office\.office-data" --reports-dir "$env:USERPROFILE\office\.office-data\reports"`，与注册时的位置一致。不加时使用项目文件夹以外的默认位置。
- 网页端口被占用时，后台服务不换端口，直接退出并把原因写进数据目录里的 `office.service.log`。
- 注册计划任务后，用 `--stop` 关闭的办公室会在 5 分钟内重新打开；要一直关闭，请用 `uninstall`。
- `sync` 会改写 Claude Code 的配置文件，请先退出 Claude Code 再执行。原配置备份在 `~/.config/office-mcp-backup`，其中可能含其他 MCP 的密钥，确认无误后可以删除。

## 构建和测试

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd test
```

`npm run build` 用于 Windows。其他系统依次运行 `npm run build:server` 和 `npm run build:ui`；填写 API Key 和常驻功能仅支持 Windows。

## 反馈

请在 [Issues](https://github.com/mizid0402-ops/multi-agent-office/issues) 中附上 Windows、Node.js 和所用工具的版本、操作步骤和错误原文。后台服务的日志是数据目录中的 `office.service.log`。提交前请删去 API Key 和个人信息。

## 许可

[MIT](LICENSE)：可以使用、修改和分享，须保留版权声明和许可证。

`npm install` 安装的第三方依赖仍按各自的许可证使用。供应商预设的做法参考了 [CC Switch](https://github.com/farion1231/cc-switch)（MIT）。
