# 办公室

给多模态分工提供一个可视化窗口。在 Claude Code、Codex 等工具里说「打开办公室」，即可在右侧查看各模型的任务、回答和待决定的问题。

[![办公室演示](docs/office-demo.webp)](docs/office-demo.mp4)

[高清视频](docs/office-demo.mp4)

## 支持的模型

| | 模型 | 使用方式 |
| --- | --- | --- |
| 基础版 | Claude、GPT、Gemini | 仅支持月付会员，不需要 API Key |
| 开启「供应商」后 | DeepSeek、智谱 GLM、Kimi、MiniMax、千问、硅基流动、OpenRouter 和自定义地址 | 使用 API Key，按量计费 |

Gemini 目前仅在 Antigravity 内使用。

## 组件

窗口始终开启，其余在「⋯ → 组件」中开关，默认关闭。

- **窗口**：任务、待决定、待看、模型库。
- **会议**：把任务转为多方会谈。
- **供应商**：接入 Claude、GPT、Gemini 以外的模型。
- **工作管家**：统一查看定论和报告。

开关后在新对话中生效。组件接口见 [docs/components.md](docs/components.md)。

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

multi-model 是分工用的 skill，自带默认模型池（Claude、GPT、Gemini），不依赖办公室也能使用。

在办公室里工作时，主控还能看到模型库中额外添加的供应商模型，与默认模型池一起比较后自行选择。供应商模型只存在于办公室，不写入 multi-model；关闭「供应商」或不使用办公室时，multi-model 仍使用默认模型池。

| | 默认模型池 | 供应商模型 |
| --- | --- | --- |
| 由谁提供 | multi-model | 办公室的模型库 |
| 派活方式 | multi-model 的派活脚本 | `office_dispatch` |
| 费用 | 会员额度 | API 按量计费 |

两种方式的过程、插话、停止和会议都显示在同一个任务中。

## 构建和测试

```
npm install
npm run build
npm test
```

`npm run build` 用于 Windows。其他系统依次运行 `npm run build:server` 和 `npm run build:ui`。

## 许可

[MIT](LICENSE)：可以使用、修改和分享，须保留版权声明和许可证。

`npm install` 安装的第三方依赖仍按各自的许可证使用。供应商预设的做法参考了 [CC Switch](https://github.com/farion1231/cc-switch)（MIT）。
