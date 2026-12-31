# Antigravity Codex Subagent

Gemini 负责需求讨论、视觉设计、资料梳理和验收，Codex 负责代码实现与测试。常规任务优先用 Sol，难题优先用 Astra。中等难度也可以选 Astra，按需使用 `medium` 或 `low` 推理等级，减少不必要的消耗。Gemini 可参考订阅级别、剩余额度和重置时间自主决定。用户指定的模型、推理等级和预算偏好优先。

桌面版通过插件开关管理，底层使用本地 stdio MCP 和官方 Codex App Server。

默认使用临时会话，适合由 Gemini 派工、追问并验收的任务。Codex 在内存中维护这些会话，常用和已归档列表都不会增加记录。验收完毕且确定无需继续时，主 Agent 应先保存要用的结论，再调用 `codex_delete` 结束该任务。

## 安装

需要 Node.js 22+、Antigravity，以及能运行 `codex app-server` 并已用 ChatGPT 登录的官方 Codex CLI。

1. 从仓库运行 `npm ci --ignore-scripts`，用 `agy plugin validate . --strict` 校验。按 Antigravity 的本地安装方式安装插件。在 Windows 上也可以把目录及其运行依赖放入 `%USERPROFILE%\.gemini\config\plugins\codex-subagent`。
2. 在 **Customizations → Installed → Codex Subagent** 启用插件，再让 Gemini「用 Codex 实现这项改动」或使用 `/codex-worker`。独立对话也可以启动 Codex。
3. 可选配置。用 `ANTIGRAVITY_CODEX_WORKSPACES` 登记额外的本机目录，值为 JSON 数组字符串。也可用 `ANTIGRAVITY_CODEX_BIN` 指定官方 Codex 可执行文件。两项都可以放在安装副本的 `mcpServers.worker.env` 中。

## 任务流程

- `codex_list_models` 查询已登录 Codex 账户的可用模型、支持的推理等级和默认等级。返回的 `usage` 附带订阅和额度快照。额度查询与模型列表并行，超过 2.5 秒或查询失败时 `usage` 为 null，仍可正常选模。启动和追问不会额外查询额度。
- `codex_start` 接收任务目标、范围、验收条件和可选的工作区内截图，立即返回任务 ID。省略目录参数时优先使用 Antigravity 当前项目，首个目录作主工作目录。无项目且未指定目录时，会为这项任务分配独立的空目录，返回 `temporaryWorkspace: true`。可以指定 `workspace` 和 `additional_workspaces`，额外目录传入空列表时只使用主目录。
- `codex_send` 可向运行中的轮次追加指令，轮次结束后用同一个 Codex 会话继续。
- `codex_expand_workspace` 为现有任务加入目录。正在运行的轮次继续使用原范围，下一次 `codex_send` 开启新轮次时采用新范围。
- `codex_watch` 用任务 ID 等待本轮完成、失败、中断或需要人工处理。每次启动新轮次调用一次，运行中追加指令沿用原来的等待。支持后台工具的 Antigravity 会在结果就绪时通知主 Agent。取消等待不影响执行。
- `codex_wait` 按需查询状态，或用游标等待最多 20 秒。可在后台等待期间检查进度。两个工具都返回 Codex 最近一条自然语言消息、改动文件和相关验证命令的退出状态。
- `codex_usage` 按需刷新订阅代号 `planType`、显示名 `planName` 和账户额度。每个窗口分别报告剩余百分比 `remainingPercent`、时长 `windowDurationMins`（分钟）和重置时间 `resetsAt`（Unix 秒）。未提供的窗口不代表额度已用完。插件不设置按百分比切换模型的阈值，也不返回邮箱、账户 ID 或付款资料。
- 任务状态中的 `usage.lastTokens` 与 `usage.contextWindow` 可估算本轮最近一次采样的上下文占用，`totalTokens` 为线程累计量。这些字段独立于订阅额度。
- `codex_monitor` 在支持 MCP Apps 的 Antigravity 桌面端按需打开只读侧栏。告诉 Gemini「打开这次 Codex 任务的监控面板」，也可从侧栏插件菜单打开后粘贴任务 ID。面板通过 MCP 每四秒读取活动任务的状态，不调用模型。仅点击「查看额度」时查询账号额度。
- `codex_cancel` 中断当前轮次，保留已有改动和会话供核对。
- `codex_delete` 接受 `codex_start` 返回的 `task_id`。它释放空闲的临时会话，或通过 Codex 的 `thread/delete` 永久删除由本插件创建的持久会话及其派生子会话。插件会清掉结果摘要与工作区信息，仅保留任务 ID、状态和游标以支持重复调用。工作区文件保留。
- `codex_close` 用于保留任务结果。持久会话会被归档，临时会话会被释放。仍可通过 `codex_wait` 查看结果。运行中或等待审批的任务需先结束，才能清理。

`codex_start.model` 接受模型列表中的 ID，例如 `gpt-6.2-astra`，并可用 `reasoning_effort` 指定该模型支持的等级。省略模型时使用本机 Codex 默认模型。选定模型但省略推理等级时，优先使用本机配置中该模型支持的等级，随后使用模型自身默认值。显式选择会随任务保留，轮次结束后可用 `codex_send` 更换。切换模型时省略等级，会按新模型重新选择。任务状态会返回 Codex 确认的 `model` 和 `reasoningEffort`。显式指定的模型或等级不可用时，该轮次会报错。

典型流程为 `codex_start` → `codex_watch` → Gemini 验收。需要返工时用 `codex_send` 开始下一轮，再调用一次 `codex_watch`。等待通过 [Antigravity 的 MCP 后台工具](https://antigravity.google/docs/mcp/) 实现，任务 ID 立即可用。仅启动任务不会注册通知。单次等待接近六小时时返回续等提示，继续等待原任务即可。若宿主不支持后台执行，工具可能前台等待，也可以改用 `codex_wait`。

插件保留 Codex 最后一条自然语言消息的全文，不要求固定格式。仍过滤私有资源链接与控制字符。若宿主截断工具显示，在开启下一轮或删除任务前，用 `codex_wait` 传入 `summary_offset: 0`，再按 `nextOffset` 读取至 null。显式分段默认每段 4,000 个 Unicode 码点，`summary_length` 可调整段长。默认不分段。

临时会话通过原连接连续追问。MCP 或 Codex 后端重启后原等待会中断，仍可查询插件保存的任务状态，但无法恢复临时会话的上下文。

需要跨重启续跑或保留完整对话时，用 `codex_start` 的 `persist: true` 创建持久会话。这种会话可能显示在 Codex 侧栏。插件也支持旧版本创建的持久任务。对持久会话执行永久删除前会核实创建来源、会话 ID、工作目录和空闲状态。升级本身不会清理已有对话。若 Codex 版本缺少删除接口，请更新本机 Codex 后重试。

从 0.5.1 起，`codex_delete` 在上述校验通过后，先通过 Codex App Server 将本任务的未读持久主会话标记为已读，再删除。插件使用 `thread/read` 返回的版本号调用 `thread/readState/update`。若版本冲突或未确认更新，插件会保留会话，供重新核对。已读会话、没有已读回执的会话和不支持该接口的旧版本沿用原清理流程。临时会话和 `codex_close` 不受影响。

这项处理只能确认 App Server 的已读状态。桌面端的任务栏角标可能延迟刷新或残留。插件不修改桌面端缓存或通知设置，也不会批量标记其他对话。已删除的旧会话无法通过这个接口补标。

## 保存生成文件

需要把用户请求的 Sound 结果保存到项目时，在 `codex_start` 或开启新轮次的 `codex_send` 中设置 `artifact_dir`，例如 `.cache/sound`。路径相对于主工作区，仅对这一轮有效。普通任务省略该参数即可。

1. 使用 Codex 原生 Sound 工具生成或取回指定音频。插件从本轮的工具完成事件接收资源，调用本机 Sound 自带的保存助手。需要已安装 Sound、可运行的 Python 3 和宿主对 Sound 文件服务的网络访问权限。
2. 主 Agent 用 `codex_wait` 查询进度。等待文件保存时任务仍为 `running`。当 `artifactStatus` 为 `saved` 时，`artifacts` 列出已核验的工作区相对路径、大小和媒体类型。每个结果使用独立子目录，原始 WAV 和私有续作文件配套保存。请将私有文件留在本地。
3. 核对文件数量后，用 `codex_send` 继续处理素材，下一轮自动带上已保存的路径。若结果为 `missing`、`partial` 或 `failed`，检查已保存的文件和原始生成记录，避免重复生成。

通用保存逻辑处理目标目录、去重、大小校验、取消和状态回传。目前仅接入 OpenAI Sound。下载地址来自 Codex App Server 中经过来源核对的工具结果，调用者只能指定相对目录。插件将文件凭据经标准输入传给保存助手。Codex 命令的网络和审批权限沿用原有策略。

## 工作区和审批

插件通过 Antigravity 的命令前钩子读取宿主为本次调用提供的 `workspacePaths`，也支持 MCP 客户端提供的 `roots/list`。项目外的目录须由用户确认或在本机配置中登记，确认只对该任务有效。如果客户端无法弹出确认，可先把目录加入 Antigravity 项目。独立任务的空目录保留在插件数据目录中，供后续轮次和读取产出使用。

Codex 使用本地 ChatGPT 登录和 `workspace-write` 沙箱。新建和续跑的委派会话默认使用 `on-request` 与 Codex 原生「帮我批准」(`auto_review`)。插件按任务工作目录读取 Codex 配置，优先使用显式设置的 `approval_policy` 和 `approvals_reviewer`，组织策略由 Codex 执行。任务状态中的 `approvalsReviewer` 是 Codex 返回的实际审查模式。仍需用户处理的动作会返回 `approval_required`，桥接器取消该请求并交给用户决定下一步。

写入范围重叠的项目一次只运行一个活动任务。插件不自动创建 Git 工作树。插件数据目录保存任务范围、恢复信息和本轮最近一条自然语言消息。Codex 自己管理会话和认证。

`codex_start.task` 和 `codex_send.message` 每次最多接受 48,000 个字符。每次调用还可以传四张主工作区内的参考图，每张至多 10 MiB。桥接器能接收至多 32 MiB 的单条 App Server 消息，包括内嵌的 Base64 图片事件。

运行 `npm test` 可验证等待、追问、同会话续跑、权限受阻与取消。 [Antigravity 插件](https://antigravity.google/docs/build-plugins/) · [Codex App Server](https://learn.chatgpt.com/docs/app-server)
