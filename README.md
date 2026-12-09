# Antigravity Codex Subagent

Gemini 负责需求讨论、视觉设计、资料梳理和验收，Codex 负责代码实现与测试。常规后端开发优先用 Sol，复杂系统、数学和算法攻坚优先用 Astra。插件从当前 Codex 账号的可用模型中选取相应版本，也支持用户指定模型和推理等级。

桌面版通过插件开关管理，底层使用本地 stdio MCP 和官方 Codex App Server。

## 安装

需要 Node.js 22+、Antigravity，以及能运行 `codex app-server` 并已用 ChatGPT 登录的官方 Codex CLI。

1. 从仓库运行 `npm ci --ignore-scripts`，用 `agy plugin validate . --strict` 校验。按 Antigravity 的本地安装方式安装插件。在 Windows 上也可以把目录及其运行依赖放入 `%USERPROFILE%\.gemini\config\plugins\codex-subagent`。
2. 在 **Customizations → Installed → Codex Subagent** 启用插件，再让 Gemini「用 Codex 实现这项改动」或使用 `/codex-worker`。独立对话也可以启动 Codex。
3. 可选配置。用 `ANTIGRAVITY_CODEX_WORKSPACES` 登记额外的本机目录，值为 JSON 数组字符串。也可用 `ANTIGRAVITY_CODEX_BIN` 指定官方 Codex 可执行文件。两项都可以放在安装副本的 `mcpServers.worker.env` 中。

## 任务流程

- `codex_list_models` 查询已登录 Codex 账户当前可用的模型、各模型支持的推理等级和默认等级。列表实时来自 Codex，随账户权限和模型更新变化。
- `codex_start` 接收任务目标、范围、验收条件和可选的工作区内截图，立即返回任务 ID。省略目录参数时优先使用 Antigravity 当前项目，首个目录作主工作目录。无项目且未指定目录时，会为这项任务分配独立的空目录，返回 `temporaryWorkspace: true`。可以指定 `workspace` 和 `additional_workspaces`，额外目录传入空列表时只使用主目录。
- `codex_send` 可向运行中的轮次追加指令，轮次结束后用同一个 Codex 会话继续。
- `codex_expand_workspace` 为现有任务加入目录。正在运行的轮次继续使用原范围，下一次 `codex_send` 开启新轮次时采用新范围。
- `codex_wait` 查询状态，或用返回的游标等待最多 20 秒。完成后返回文件、相关验证命令的退出状态和 Codex 摘要。
- `codex_cancel` 中断当前轮次，保留已有改动和会话供核对。
- `codex_close` 供主 Agent 验收后明确结束任务。它归档已停止的 Codex 会话，保留对话记录、任务结果和工作区文件。已归档任务仍可用 `codex_wait` 查看结果。若需要再派工，创建新任务。

`codex_start.model` 接受模型列表中的 ID，例如 `gpt-6.2-astra`，并可用 `reasoning_effort` 指定该模型支持的等级。省略模型时使用本机 Codex 默认模型。选定模型但省略推理等级时，优先使用本机配置中该模型支持的等级，随后使用模型自身默认值。显式选择会随任务保留，轮次结束后可用 `codex_send` 更换。切换模型时省略等级，会按新模型重新选择。任务状态会返回 Codex 确认的 `model` 和 `reasoningEffort`。显式指定的模型或等级不可用时，该轮次会报错。

MCP 与 Codex 保持连接时，任务可在 Gemini 对话交互期间继续运行。Gemini 主动查询结果；后台完成事件不会自动开启新的 Gemini 轮次。断线后读取已保存的任务状态，显式发送新指令才能恢复已有的 Codex 会话。

Codex 使用本机的会话目录，因此桥接任务也可出现在 Codex 的常用对话列表。归档后可以在 Codex 的已归档对话里找到。默认活跃会话和归档目录分别是 `~/.codex/sessions` 和 `~/.codex/archived_sessions`，设置 `CODEX_HOME` 时使用相应目录。

## 工作区和审批

插件通过 Antigravity 的命令前钩子读取宿主为本次调用提供的 `workspacePaths`，也支持 MCP 客户端提供的 `roots/list`。项目外的目录须由用户确认或在本机配置中登记，确认只对该任务有效。如果客户端无法弹出确认，可先把目录加入 Antigravity 项目。独立任务的空目录保留在插件数据目录中，供后续轮次和读取产出使用。

Codex 使用本地 ChatGPT 登录和 `workspace-write` 沙箱。新建和续跑的委派会话默认使用 `on-request` 与 Codex 原生「帮我批准」(`auto_review`)。插件按任务工作目录读取 Codex 配置，优先使用显式设置的 `approval_policy` 和 `approvals_reviewer`，组织策略由 Codex 执行。任务状态中的 `approvalsReviewer` 是 Codex 返回的实际审查模式。仍需用户处理的动作会返回 `approval_required`，桥接器取消该请求并交给用户决定下一步。

写入范围重叠的项目一次只运行一个活动任务。插件数据目录保存任务范围、恢复信息和简短结果；Codex 自己管理会话和认证。

`codex_start.task` 和 `codex_send.message` 每次最多接受 48,000 个字符。每次调用还可以传四张主工作区内的参考图，每张至多 10 MiB。桥接器能接收至多 32 MiB 的单条 App Server 消息，包括内嵌的 Base64 图片事件。

运行 `npm test` 可验证等待、追问、同会话续跑、权限受阻与取消。 [Antigravity 插件](https://antigravity.google/docs/build-plugins/) · [Codex App Server](https://learn.chatgpt.com/docs/app-server)
