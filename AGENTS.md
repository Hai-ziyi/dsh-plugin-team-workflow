# 团队工作流项目规则（dsh-plugin-team-workflow）

本文件是工作区级硬性规则；主 Agent 与所有角色必须遵守。审计与状态由 `dsh-plugin-team-workflow` 插件持久化在 `.dsh/team-workflow/`。

## 1. 分流：快慢路径

- **确定的小 bug 直接修（快路径）**：根因已确认、只影响本地小范围、没有外部副作用时，使用 `team_begin` 的 `change_type="small-bug"`、`confirmed_small_bug=true`、`local_only=true`，只委派 `coder`；不启动 Architect / Guardian 完整流程。
- **新需求、不确定问题、影响外部的改动走完整四角色流程（慢路径）**：`Architect → Guardian（方案审查）→ Coder → Guardian（终审）→ Ops`，方案阶段与实施阶段各自最多 3 轮；Guardian fail 回上游。超限或真修不动必须停下上报，不得无限循环。
- 不得把新需求、不确定问题或影响外部的改动标成快路径；不确定时一律 slow。

## 2. Guardian 通过门槛：未通过不得收口

- **未通过 Guardian 的 pass，不得执行 `git commit`、`git tag`、`git push` 或任何发布动作。**
- 方案阶段 Guardian 的 pass 只允许进入 Coder 实施；只有**实施阶段 Guardian 终审 pass** 才允许 commit/tag 与进入 Ops。插件的 `tools/pre-execute` 对 commit/tag/push/发布强制检查这个门槛。
- 不得伪造 Guardian 的 `pass`，不得代替 Guardian 宣布通过；审查结论必须是结构化 `{ verdict, issues, summary }`。Guardian 为只读角色，无 shell、无写入工具。

## 3. 产物版本只追加不覆盖

- **TASK.md 每轮内容只追加保存，不覆盖历史**。历史快照位于 `.dsh/team-workflow/history/<workflow-id>/`，每轮 Guardian 审查对应的 TASK 内容保存为 `TASK-<序号>-<phase>-r<round>.md`。
- **审查结论只追加保存**：同一目录的 `review-<序号>-<phase>-r<round>.json` 保留该轮完整 verdict / issues / summary / round。不得修改或删除已有历史文件。
- 当前 TASK.md 可被 Architect 修订，但修订前的内容必须在上述历史中可追溯；不要通过重写历史文件来“修复”记录。

## 4. Human-in-the-loop：对外发布与危险操作

- **对外发布必须先取得用户一次性明确批准**：`git push`、创建 Release、上传、部署、`npm publish`、基础设施 apply、Kubernetes 变更、远程 SSH/HTTP 写请求等会被 pre-execute 硬拦截并生成 `pendingApprovals`。
- 被拦后必须由主 Agent 调用 `team_request_approval` 走真实 DSH `approval.request`；用户未给出 `allowed-once` 前，原命令不得执行，`team_handoff` 也会拒绝。批准仅对**精确的那一条命令**有效，用后即消费；再次执行必须重新获批。用户拒绝则停止并上报。
- 递归删除、`git reset --hard`、`Drop Table`、`Invoke-Expression` 等危险操作同样走该硬 gate。真歧义用 `team_ask_user`（真实 `userQuestions.ask`）停下等待用户拍板，不让子代理猜。
- 审批弹窗需要会话 approval policy 设为 `ask`（例如 DSH 权限预设的 workspace-write / ask）；策略为 `never` 时会自动拒绝，不得绕过。

## 5. 令牌只记位置不记值

- 任何项目记忆、团队共识、发布清单、TASK.md、命令或日志都**不得写入、回显或展开令牌/密钥的值**。
- Ops 的令牌约定只记录**位置或引用名**（如 `GITHUB_TOKEN` 环境变量名、DSH credentials 引用名）；不要复制密钥到工作区文件。

## 6. 团队记忆与交接

- 使用 `team_begin` 启动任务；使用 `team_handoff` 生成交接内容并原样执行返回的 `action`。交接需显式注入 TASK.md 全文/增量 + 上一步 Guardian 结构化结论 + 角色背景。
- 记忆自动沉淀在 `.dsh/team-workflow/memory.json`：方案通过、终审通过、用户拍板、发布流程完成由插件自动写入；角色只接收各自的记忆切片。Guardian 多轮审查必须复用同一子代理 Session（`send_message`），不得重新 spawn。
