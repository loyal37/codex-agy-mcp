# Codex AGY MCP

在本机 Codex 里把代码审查、排查和实现任务交给 Google Antigravity CLI。Codex 通过 MCP stdio 启动服务。服务运行官方 `agy` 的流式无界面会话，从中读取进度、答复和用量。

## Windows 安装

需要 Node.js 20+ 和已安装的 Antigravity CLI。Git 用于创建 worktree 和查看差异。第一次使用时，在终端通过 `agy` 或 `agy acp --login` 完成 Google 登录。

```powershell
Set-Location -LiteralPath 'F:\codex agy mcp'
npm.cmd ci --ignore-scripts
.\scripts\register.ps1
npm.cmd run doctor
```

注册名为 `codex-agy`。在 Codex 里打开新对话后即可使用。脚本会解析 Node、`agy.exe` 和 Git 的本机路径，目录名可以包含空格。用 `codex mcp get codex-agy` 查看注册，用 `codex mcp remove codex-agy` 移除注册。

在其他支持 stdio 的 MCP 客户端里，把启动命令设为 Node 的绝对路径，把唯一的启动参数设为 `F:\codex agy mcp\src\server.mjs`。执行 `npm.cmd run doctor -- --probe-auth` 会用已登录的 `agy` 在空目录发送一次固定探测请求。

## 在 Codex 里使用

> 用 codex-agy 的 `plan` 模式审查当前项目最近的改动，列出会影响正确性的发现和建议验证的测试。

> 用 codex-agy 在沙箱里审查当前 Git 改动，自动附带 Git 补丁，任务超时设为 20 分钟。等到最后状态并给我完整的发现。

> 让 codex-agy 在独立 worktree 里实现这个小改动。等它完成后，给我看结果、测试输出摘要和 Git diff。

工具调用时传实际项目的绝对路径 `cwd`。委派默认立即返回任务 ID。短任务可用 `waitMs` 等一会儿，长任务用 `agy_status` 或 `agy_events` 查看进展。

| MCP 工具 | 用途 |
| --- | --- |
| `agy_check` | 查看 CLI 路径、版本、能力和任务并发配置。可选真实登录探测。 |
| `agy_catalog` | 用官方 CLI 列出模型、定制代理或已有会话。 |
| `agy_delegate` | 新建委派任务。可选模型、推理强度、代理、超时、上下文文件、Git 审查快照、额外目录、工作区模式和 JSON Schema。 |
| `agy_status` | 查看任务状态。可选短时等待。 |
| `agy_list` | 查看最近任务及其状态。 |
| `agy_events` | 按游标读取进度、流式答复片段、工具名称和诊断。 |
| `agy_result` | 查看答复、完成判定、结构化输出、用量、权限拒绝和 CLI 退出状态。支持长答复分页。 |
| `agy_cancel` | 请求取消队列任务或结束正在运行的 `agy` 进程。 |
| `agy_continue` | 在原工作区继续指定任务的 Antigravity 会话，生成新的任务 ID。 |
| `agy_diff` | 保存完整本地补丁并返回预览。用 `format: "file"` 直接取文件路径，或带 `snapshotId` 对同一份补丁分页。指定单个未跟踪文件可生成它的补丁。 |
| `agy_release_worktree` | 移除已结束且干净的托管 worktree，保留对应 Git 分支。 |

## 工作区和任务选项

- `mode` 默认 `plan`，适合审查和分析。服务为这轮调用启用计划所需的斜杠命令展开。传参时保留默认或使用 `disableSlashCommands: false`。显式选择 `accept-edits` 来派实施任务。`auto` 会启用官方终端沙箱。`inherit` 使用你在 `agy` 里的设置。工具调用仍按官方 CLI 的权限规则运行。
- `isolation: "workspace"` 直接使用提供的工作目录，可见其中的未提交改动。`isolation: "worktree"` 从当前 Git 仓库已提交的 `HEAD` 建立分支 `codex-agy/<任务 ID>`。后续会话继续使用同一 worktree。
- `contextFiles` 把明确指定的 UTF-8 文本附到任务，合计上限 128 KiB。`additionalDirs` 用于显式向 CLI 加入额外目录。使用 worktree 时，仓库内的绝对路径会映射到对应副本。
- Git 审查可选 `gitContext: true`。桥接先在本地用 Git 生成补丁，再把快照提供给 `agy`。大补丁以文件形式提供。任务结果的 `job.gitContext` 带基线提交、快照 ID 和 SHA-256，可用于复核实际审查的是哪份改动。未跟踪文件以路径列表提供，可用 `contextFiles` 明确附带其中的文本文件。
- `jsonSchema` 由 CLI 验证最终输出。可通过 `agy_result` 读取结构化结果。出现空回复时，桥接会返回 `AGY_PERMISSION_DENIED` 或 `AGY_EMPTY_RESPONSE`，并保留原始退出码、CLI 状态和拒绝记录。有答复且发生权限拒绝的任务以 `answered_with_permission_denials` 标明完成情况。
- `agy_diff` 的 `offset` 和 `maxChars` 用于预览，单次最多返回 80,000 个字符。用返回的 `artifact.snapshotId` 分页可读取同一份内容。完整补丁的绝对路径在 `artifact.path`。`agy_events` 用返回的 `nextAfter` 续读。
- 任务超时默认 10 分钟，可按任务调整。状态调用接受更长的 `waitMs`，每次分配最多 45 秒，并在缩短时返回 `wait`。仍在运行的任务可继续轮询。每个 MCP 服务进程默认并发两个独立任务，同一会话的续跑使用同一把会话锁。
- 在直接工作区查看 diff 时，Git 基线差异也可能包含启动前已有的修改。worktree 中的改动可先用 `agy_diff` 审核，再从对应分支或目录提取。取消前已经产生的改动也可用该工具检查。

## 本地状态

任务元数据、最终答复和分段事件默认保存在 `%LOCALAPPDATA%\codex-agy-mcp`。worktree 也在该目录下。服务记录摘要和结果，登录凭证由原版 `agy` 管理。正常关闭 MCP 连接时会取消这个连接启动的活动任务，已完成的历史可在下一次连接中查询。主机异常退出时，未记录终态的任务可能显示 `interrupted`。

| 环境变量 | 用途 |
| --- | --- |
| `AGY_MCP_BIN` | 覆盖原生 `agy.exe` 的绝对路径。 |
| `AGY_MCP_GIT_BIN` | 覆盖 Git 可执行文件的绝对路径。 |
| `AGY_MCP_STATE_DIR` | 指定本地任务和 worktree 目录。 |
| `AGY_MCP_MAX_JOBS` | 每个服务实例的并行任务数，范围 1 至 16，默认 2。 |

## 开发验证

`npm.cmd test` 用 MCP stdio 客户端和可控的 CLI 测试替身，验证计划参数、空回复判定、长等待、跨连接取消、会话续跑、Git worktree 和大补丁快照。

参考接口见 [Google Antigravity 无界面模式](https://antigravity.google/docs/cli/headless/) 和 [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk)。
