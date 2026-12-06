# Antigravity Codex Subagent

在 Antigravity 中把实现任务交给本机 Codex。Gemini 负责讨论需求、设计与验收；Codex 在后台改代码和测试。桌面版通过插件开关管理，底层使用本地 stdio MCP 和官方 Codex App Server。

## 安装

需要 Node.js 22+、Antigravity，以及能运行 `codex app-server` 并已用 ChatGPT 登录的官方 Codex CLI。

1. 从仓库运行 `npm ci --ignore-scripts`，用 `agy plugin validate . --strict` 校验。按 Antigravity 的本地安装方式安装插件。在 Windows 上也可以把目录及其运行依赖放入 `%USERPROFILE%\.gemini\config\plugins\codex-subagent`。
2. 在 Antigravity 打开项目。在 **Customizations → Installed → Codex Subagent** 启用插件，再让 Gemini「用 Codex 实现这项改动」或使用 `/codex-worker`。
3. 若客户端无法返回项目目录，可在安装副本的 `mcpServers.worker.env` 中用 `ANTIGRAVITY_CODEX_WORKSPACES` 登记绝对路径，值为 JSON 数组字符串。也可用 `ANTIGRAVITY_CODEX_BIN` 指定官方 Codex 可执行文件。

## 任务流程

- `codex_start` 接收任务目标、范围、验收条件和可选的工作区内截图，立即返回任务 ID。默认将 Antigravity 当前项目报告的目录设为可写工作区，首个目录作主工作目录。可指定 `workspace` 和 `additional_workspaces`，传入空列表则只使用主目录。
- `codex_send` 可向运行中的轮次追加指令，轮次结束后用同一个 Codex 会话继续。
- `codex_expand_workspace` 为现有任务加入目录。正在运行的轮次继续使用原范围，下一次 `codex_send` 开启新轮次时采用新范围。
- `codex_wait` 查询状态，或用返回的游标等待最多 20 秒。完成后返回文件、相关验证命令的退出状态和 Codex 摘要。
- `codex_cancel` 中断当前轮次，保留已有改动和会话供核对。

MCP 与 Codex 保持连接时，任务可在 Gemini 对话交互期间继续运行。Gemini 主动查询结果；后台完成事件不会自动开启新的 Gemini 轮次。断线后读取已保存的任务状态，显式发送新指令才能恢复已有的 Codex 会话。

## 工作区和审批

插件通过 MCP `roots/list` 获取 Antigravity 当前项目打开的实际目录。项目外的目录须由客户端弹出确认后，才可加入该任务。确认只对该任务有效。若客户端无法请求确认，需先把目录加入 Antigravity 项目，或用本机配置登记该目录。

Codex 使用本地 ChatGPT 登录、`workspace-write` 与 `on-request`。合格的自动审查沿用本机 Codex 配置。需要真实用户处理的 Codex 动作会返回 `approval_required`，桥接器取消该请求并交给用户决定下一步。

写入范围重叠的项目一次只运行一个活动任务。插件数据目录保存任务范围、恢复信息和简短结果；Codex 自己管理会话和认证。

运行 `npm test` 可验证等待、追问、同会话续跑、权限受阻与取消。 [Antigravity 插件](https://antigravity.google/docs/build-plugins/) · [Codex App Server](https://learn.chatgpt.com/docs/app-server)
