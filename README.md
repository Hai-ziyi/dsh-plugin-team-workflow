# dsh-plugin-team-workflow

DeepSeek Harness（DSH）的四角色团队工作流插件。当前版本 **0.4.0**，四个阶段全部完成：四角色预设与委派、显式交接与有界循环、三层团队记忆与硬 HITL 节点、AGENTS.md 项目规则与独立分发。

## 当前能力

### 角色、模型与工具

| 预设 id | 模型（`deepseek-official`） | 预设内工具 |
|---|---|---|
| `architect` | `deepseek-v4-pro` | `read`、`glob`、`grep`、`write`、`edit`、`apply_patch` |
| `guardian` | `deepseek-v4-pro` | `read`、`glob`、`grep`、`git_diff`（只读；无 shell、无写入） |
| `coder` | `deepseek-v4-pro` | 读、搜索、写、编辑、`apply_patch`、`pwsh`（Windows）/ `bash` |
| `ops` | `deepseek-flash` | 同 Coder，用于本地构建、测试、打包、标记、签名命令 |

主 Agent 有四个独立的官方 `dsh-tool-subagent` 实例：`architect`、`guardian`、`coder`、`ops`，均为 `provider: spawn`、对应 `agentPreset`、固定 `agentOptions` 模型、`maxDepth: 1`。每个角色预设用 `ctx.tools.restrict` 隐藏所有编排 gate、记忆工具、控制工具，不串角色。Guardian 的只读 `git_diff` 在 `src/git-diff.ts`：`head` / `working` / `staged`，可选 `path`、`context`，上限 200,000 字节，不走 shell，不显示未跟踪新文件。

主 Agent 的编排工具：`team_begin`、`team_status`、`team_handoff`、`team_record_review`、`team_escalate`、`team_read_memory`、`team_add_memory`、`team_ask_user`、`team_request_approval`。主 Agent 还会收到约 1.7k 字符的 `team-workflow:protocol` 系统提示词（order 2900）与动态 `team-workflow:memory-slice`（order 50）。

### 三层团队记忆

存储在工作区 `.dsh/team-workflow/memory.json`，项目内所有会话共享：

- **项目记忆**：项目根目录、项目背景、自动检测的技术栈 / 顶层目录结构、方案通过与终审通过摘要、用户拍板、发布流程完成。`team_begin` 自动采集背景/技术栈/目录；无需模型“记得写”。
- **工作流状态**：最近 workflow 的 id、mode、status、phase、round/roundLimit、nextRole、TASK.md 版本（内容 sha256 前 12 位）、任务拆分待办、reviewCount、lastReview、lastDecision、lastEscalation、更新时间。每次状态保存都更新。按主 Session 的 gate 状态仍保留在 `.dsh/team-workflow/<main-session>.json`。
- **团队共识**：默认自动植入 `review` / `implementation` / `release` / `tokens` 四类基线（审查标准、实施约定、发布约定、令牌位置约定）；可用 `team_add_memory` 追加或更新，consensus category 还支持 `general`。

**自动沉淀触发点**（由插件在状态转换 / 事件中写入，不依赖模型自觉）：

| 触发 | 自动写入 |
|---|---|
| 方案通过（plan Guardian pass） | 项目记忆“方案通过”+ 摘要 + TASK.md 版本；工作流快照推进 |
| 终审通过（implementation Guardian pass） | 项目记忆“终审通过”+ 摘要 + TASK.md 版本 |
| 用户拍板（`team_ask_user` 回答、`team_request_approval` 结果） | 项目记忆“用户拍板 / 用户批准/拒绝”+ 工作流快照 `lastDecision` |
| 发布流程完成（Ops 完成、workflow completed） | 项目记忆“发布流程完成”+ TASK.md 版本 + 工作流快照 |

**防膨胀**：条目有 `createdAt` / `updatedAt` / `seenCount` / `source` / `tags`；相同文本按归一化指纹去重（更新而非追加）；每层最多 **64** 条、单条最多 **2400** 字符，每次写入执行 compaction 淘汰最旧条目并记录 `stats.pruned` / `lastCompactedAt`。

**按角色切片注入**（动态系统提示词 section，只加载允许的层）：

| 角色 | 注入的记忆切片 |
|---|---|
| Architect | 项目记忆 + 全部团队共识 |
| Guardian | 仅共识 `review` + 工作流中的上次审查结论 / TASK.md 版本 |
| Coder | 仅共识 `implementation` + 工作流 TASK.md 版本 / 待办（TASK.md 全文或增量另由 `team_handoff` 显式注入） |
| Ops | 仅共识 `release` + `tokens`（发布规范 + 令牌位置约定） |
| 主 Agent（新会话） | 项目记忆 + 最近工作流状态（`team-workflow:memory-slice`，新会话首次请求前即可用） |

`team_read_memory` 可按层 / 关键词读取，`team_add_memory` 可手工补充。所有切片是 scope 内 Agent 的 provider 函数在每次请求时读取同一项目文件，因此新会话开局自动看到项目背景和工作流状态。

### 循环、交接与分流（阶段 2）

- Handoff：`team_handoff` 返回必须原样使用的 `action`。prompt 含 TASK.md 全文（`task_mode=full`）或增量（`delta`，仅复用已有 child 时）、上一步 Guardian 的 `{verdict, issues, summary}`、任务背景和角色职责。新 child 首次必须 full；Architect 首轮无 TASK.md 时为明确占位。`role` 必须等于 `nextRole`，否则 gate 拒绝。
- 每阶段最多 3 轮：Guardian fail 回上游 Architect / Coder，并在同一阶段 round+1；第 3 轮仍 fail → `escalated`、`nextRole=null`，随后 `team_handoff` 被拒绝。`team_escalate` 可主动停止。
- 快路径：只有 `small-bug + confirmed_small_bug=true + local_only=true` → 只允许 Coder，完成后直接 `completed`，不产生 Guardian review。
- 慢路径：`plan`（Architect → Guardian）→ `implementation`（Coder → Guardian）→ `release`（Ops）→ `completed`。
- Guardian 续接：首轮真实 spawn 名为 `team-guardian` 的 child；之后每轮 `team_handoff` 返回 `send_message` 给同一 child。DSH 的 local child 空闲后释放 live handle，但持久 Session 保留；`send_message` 冷恢复同一 child Session id（验证中 Guardian 2 次启动事件、1 个 distinct id），不重新 spawn、不创建新 child。
- 角色完成由真实 `subagent/start` / `subagent/end` 事件自动记录；Guardian 的结构化 JSON 自动解析；解析失败记 `lastError`，可用 `team_record_review` 补录。

### Human-in-the-loop 硬节点（阶段 3）

1. **对外发布 / 危险 shell 命令自动硬拦截**：`tools/pre-execute` 监听器在工具执行前检查 `pwsh` / `bash` 的 `command`：
   - 对外发布：`git push`、`gh release`、`npm/pnpm/yarn publish`、`docker push`、`terraform apply`、`kubectl` 变更、`helm install/upgrade`、云部署 / 上传、`curl -X POST` / `Invoke-RestMethod -Method Post` 等；
   - 危险操作：`rm -rf`、`Remove-Item -Recurse`、`git reset --hard`、`git clean -fd`、`DROP TABLE`、`Invoke-Expression`、`shutdown`、`Format-Volume`、`mkfs`、`dd if=` 等。
   - 命中后**不调用工具主体**，返回 `TEAM_HITL_APPROVAL_REQUIRED`，在 `.dsh/team-workflow/approvals.json` 记录 pending action，并设置主工作流 `lastError`。此时 `team_handoff` 被 `HITL_APPROVAL_REQUIRED` 拒绝。
2. **真实 approval 节点**：主 Agent 必须调用 `team_request_approval({approval_id})`；它在主 Agent 自身的 open turn 中调用 `ctx.approval.request(...)`（DSH `dsh-user-approval`）。只有 `allowed-once` 才把 action 置为 approved 并允许继续；`rejected` 会把 workflow `escalated`（`escalation.reason='approval_rejected'`）；`cancelled/unavailable` 保持 pending、必须重试。
3. **一次性精确授权**：批准后 `team_handoff` 会把获批的**精确命令**追加进 prompt（“已获用户一次性批准的动作”），同一角色角色重试时 pre-execute hook 只消费一次匹配相同 root / role / tool / normalized command 的 grant；再次执行同命令会被重新拦截并生成新的 pending approval。`team_status` 的 `pendingApprovals`、`approvedGrants`、`recentApprovalActions` 可查询。
4. **真歧义 ask 节点**：`team_ask_user` 使用 `ctx.userQuestions.ask`（DSH `dsh-user-questions`）阻塞等待真实用户回答（可用选项或自定义回答），回答自动沉淀为“用户拍板”记忆。由于 DSH 禁止 subagent 直接调用 ask_user_question，只有主 Agent 可使用；协议要求真歧义必须先问用户。

> 注意：DSH 的审批弹窗是否出现由会话的 approval policy 决定。当前实际 desktop 会话是 `danger-full-access` / `never` 策略时，`team_request_approval` 会得到确定性的 `rejected`（严禁绕过）；要让用户点击批准，请在 DSH 权限预设里选择允许审批（approval policy=`ask`）并确保有交互 answerer。角色子代理的 approval policy 被 DSH 固定为 `never`，所以审批必须由主 Agent 发起。

### 持久化状态文件

- `.dsh/team-workflow/<main-session-id>.json`：本主会话的 gate 状态（Phase 2 格式，含 children/reviews/escalation）。
- `.dsh/team-workflow/memory.json`：全项目共享的三层团队记忆 + 最近 workflow snapshot。
- `.dsh/team-workflow/approvals.json`：pending / approved / consumed / rejected 的 HITL 动作记录；grant 只匹配精确命令并消费一次。

### 阶段 4：AGENTS.md、追加历史与分发

- 工作区根目录 `AGENTS.md`（主 Agent 与角色自动读取）固化：小 bug 快路径、其余慢路径；未通过 Guardian 终审 pass 不得 commit/tag/push/发布；产物与审查历史只追加不覆盖；对外发布先取得一次性明确批准；令牌只记位置不记值。
- `tools/pre-execute` 同时强制 **终审 pass 门槛**：`git commit` / `git tag` 在实施阶段 Guardian 终审 pass 之前返回 `TEAM_WORKFLOW_PASS_REQUIRED`；`git push` / 发布同样先检查终审 pass，再走一次性 approval。不存在“用一次批准绕过未通过审查”的路径。
- 历史目录 `.dsh/team-workflow/history/<workflow-id>/`：每轮 Guardian 审查追加 `TASK-<序号>-<phase>-r<round>.md` 与 `review-<序号>-<phase>-r<round>.json`；使用 `flag: 'wx'` 独占创建，重复保存不覆盖旧轮次。主 TASK.md 可继续修订，但每轮快照不可变。
- 打包产物为 `dist/dsh-plugin-team-workflow-0.4.0.tgz`（`pnpm pack`）；tarball 只含运行时代码/资产/测试夹具/说明，不含 `node_modules`、`~/.dsh` 或本机绝对路径。运行时 `dependencies` 为空，`devDependencies` 只用于构建与测试，安装为 tarball 依赖时不会安装 devDependencies。

## 文件结构

| 路径 | 作用 |
|---|---|
| `cordis.patch.yml` | bundle 根行、四个 `dsh-tool-subagent` 实例、`workflow-tools` gate 插件行、四个预设 |
| `src/index.ts` | 包根 Host 入口 |
| `src/role-router.ts` | 预设作用域模型路由 + 隐藏编排工具限制 |
| `src/git-diff.ts` | Guardian 专属只读 `git_diff` |
| `src/workflow-core.ts` | 纯状态机：triage、回环、上限、交接 prompt、Guardian JSON 解析、action 选择 |
| `src/workflow-store.ts` | gate 状态读写；保存时同步团队记忆与自动触发 |
| `src/workflow-tools.ts` | 9 个编排工具、协议/记忆切片注入、subagent 事件捕获、`tools/pre-execute` 硬 gate、approval/ask 接线 |
| `src/team-memory.ts` | 三层记忆文件、自动沉淀、去重、时间戳、compaction、按角色切片文本 |
| `src/team-approval.ts` | shell 危险/发布分类、pending approval 存储、一次性 grant 匹配与消费 |
| `scripts/build.mjs` | TS 类型剥离构建 + `tsc` 声明 |
| `scripts/verify-phase1.mjs` / `verify-phase2.mjs` / `verify-phase3.mjs` | 隔离 profile 的分阶段运行时验证 |
| `scripts/verify-phase3.mjs` | 自动沉淀、角色切片、新会话恢复、发布前拦截、allowed-once、rejected、ask 节点 |
| `test/*.test.mjs` | 41 个静态/单元/假宿主集成测试（记忆、切片、分类、approval、终审 pass 门槛、历史归档、gate、diff、角色） |
| `test/results/phase*-live-verification.json` | 运行时证据 |
| `locale/en.json` / `locale/zh.json` / `icon.svg` | Plugins 标题、描述、图标 |

## 安装与使用

本插件已通过 `plugin_manager` 以本地目录 link 安装到 `desktop` profile（profile 的 `package.json` 依赖和 `dsh.profile.bundles` 持久化）。在运行中的 Host 里，`plugin_manager` 的 `list_plugins` 显示 `team-workflow`、四个 `team-*-tool`、`team-workflow-tools` 和四个预设 active。修改本地 `lib/` 后通过 `plugin_manager set_bundle` 重新启用刷新；当前主会话已收到更新后的编排工具 schema、阶段规则和 `AGENTS.md` 上下文。

### 另一台机器安装

前置：DSH **0.3.0-rc.5 或更高** 的 0.3.x 版本（`package.json` 的 `engines.dsh` 已声明）、`git` 在 PATH 上（Guardian 的只读 `git_diff` 需要）。运行时不需 `npm install` 任何依赖。

**方式 A：本地目录**

1. 将整个 `dsh-plugin-team-workflow` 目录复制到目标机器（不要复制 `node_modules` 也可工作，`lib/` 是已构建产物）。
2. 打开 DSH 的 **Plugins / 插件** 页面，选择 **Add plugin / 添加插件**，选中该目录；或在命令行用 `dsh plugin --profile <profile> add <目录路径>`（此命令需要该环境的 pnpm；或按 DSH 界面引导安装本地目录）。
3. 确认 bundle enabled；新开一个会话，在预设选择器能看到 Architect/Guardian/Coder/Ops，工具列表有四个命名委派工具，即为安装成功。现有会话/预设修订需要新会话或重载才拿到新定义。

**方式 B：可分享 tarball**

```sh
cd dsh-plugin-team-workflow
pnpm install
pnpm run build
pnpm pack --pack-destination dist
```

得到 `dist/dsh-plugin-team-workflow-0.4.0.tgz`；将它复制到另一台机器后，在 DSH **Plugins → Add plugin** 选择该 tarball（或通过 `dsh plugin --profile <profile> add <tgz 路径>`）。本机已用**相同的 tarball 安装到全新的隔离 profile** 做等价验证（见下方阶段 4 验证），tarball 内无 `node_modules`、无本机绝对路径、无 profile 状态文件。

### 把 approval 预设切到 ask

DSH 默认的 `danger-full-access` 权限预设是 `approval: never`——这种策略下，Ops 的 `git push` 等仍会被硬拦截，但 `team_request_approval` 会确定性地得到 `rejected`，不会弹窗。要真正看到并批准 HITL 节点：

1. 在 DSH **权限预设** 下拉框（会话输入框旁）选择 **Workspace write**（`workspace-write` + `approval: ask`）；或创建/编辑自定义权限预设，把 `approval` 设为 `ask`。
2. 确认当前桌面客户端连接着 answers（Web/Desktop 正常自带 approval 卡片）；无人应答、超时或 `never` 都按 fail-closed 处理，不会放行。
3. 让 Ops 执行 `git push` / `npm publish` 等，pre-execute 返回 `TEAM_HITL_APPROVAL_REQUIRED`；主 Agent 调 `team_request_approval` 后界面出现一次性批准卡片。用户批准（`allowed-once`）后主 Agent 再次 `team_handoff`，让同一角色重试精确命令；批准只生效一次。

当前实际 desktop 会话是 `danger-full-access / never`，因此实际使用时需按上一步切换预设，插件不会绕过用户策略。

主 Agent 流程：

1. 任务开始先 `team_begin(...)`；它自动采集项目背景/技术栈/目录结构、默认共识和 workflow snapshot。普通问答无需启用。
2. 每次动作前看 `team_status` 的 `nextRole`、`pendingApprovals`、`lastError`；按 `team_handoff` 返回的 `action` 原样委派。
3. 新会话开局 system prompt 已包含 `team-workflow:memory-slice`（项目记忆 + 最近工作流状态）；需要细节用 `team_read_memory`。
4. 遇到 shell 命令被 `TEAM_HITL_APPROVAL_REQUIRED` 拦截时，不重试；调用 `team_request_approval({approval_id})` 等用户决定。批准后再次 `team_handoff`，把同一角色重试精确命令；拒绝则停止上报。
5. 真歧义用 `team_ask_user` 提问并等待；用户回答会自动写入记忆。

## 验证

```sh
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
```

本次结果：**41 / 41 测试通过**；build / typecheck 通过。

隔离 base-only profile 的 `verify-phase3.mjs`（已有 `test/results/phase3-live-verification.json`）结果：

- `team_begin` 自动写入 5 条项目记忆（背景、TypeScript 技术栈、src 目录结构、项目根目录等）与 9 条共识（4 个默认类别 + 测试哨兵）；
- 通过真实角色工具 spawn 四个角色并读取其真实 prompt assembly：四角色 `team-workflow:memory-slice` 都在 order 50；Architect 有 project+consensus、Guardian 有 review+上次结论、Coder 有 implementation+TASK.md 状态、Ops 有 release+tokens；哨兵互不串（如 Guardian 不含项目/实施/发布/令牌/general 哨兵，Ops 不含项目/审查/实施/general 哨兵）；
- 方案通过 / 终审通过 / 发布流程完成分别自动写入 `trigger:plan-passed` / `trigger:final-review-passed` / `trigger:release-completed` 项目记忆并更新 workflow snapshot；
- 新建第二个主 Session（同 workspace，不同 Session id），在任何工具调用前组装其首轮 system prompt：`memory-slice` 含 `PROJECT_SENTINEL_P3`、`最近工作流状态`、`completed`、前一个 workflow 标题和 `PASS_SUMMARY_SENTINEL`；`team_read_memory` 也恢复出 workflow snapshot；
- 通过 fake shell 工具经真实 `tools/pre-execute` 管线：`git push origin main` 在批准前返回 `TEAM_HITL_APPROVAL_REQUIRED`，**fake shell 执行计数 0**；`team_status.pendingApprovals` 出现；调用真实 `approval.request` 并由测试 answerer 返回 `allowed-once` 后，`team_handoff` 的 prompt 附加精确批准命令，重试命令通过 hook、**执行计数 1**、grant 被消费；再次 `npm publish` 被重新拦截；answerer 返回 `rejected` 后状态 `escalated`、`escalation.reason='approval_rejected'`、执行计数仍为 1；
- `team_ask_user` 经真实 `userQuestions.ask`（测试 answerer）返回“方案 A”，项目记忆自动出现“用户拍板 … → 方案 A”。

完整结果：[test/results/phase3-live-verification.json](<C:/Users/Administrator/Documents/deepseek-harness/default-workspace/dsh-plugin-team-workflow/test/results/phase3-live-verification.json>)。

**阶段 4 分发等价验证**：`pnpm pack` 生成的 `dist/dsh-plugin-team-workflow-0.4.0.tgz` 经 `tar -tzf` 检查包含 `lib/`、`src/`、`cordis.patch.yml`、`locale/`、`icon.svg`、README、测试和 scripts，**不含 `node_modules`、`.dsh/` 状态或本机绝对路径**。在全新隔离 profile `team-wf-dist-verify` 中用 `"dsh-plugin-team-workflow": "file:./dsh-plugin-team-workflow-0.4.0.tgz"` 安装（pnpm 提取出的真实包副本，非 workspace link），再完整运行本 README 描述的 `verify-phase3.mjs`，全部通过；结果为 [test/results/phase4-distribution-live-verification.json](<C:/Users/Administrator/Documents/deepseek-harness/default-workspace/dsh-plugin-team-workflow/test/results/phase4-distribution-live-verification.json>)。这一结果同时验证了阶段 4 的终审 pass 门槛（`beforeFinalPass.reason=TEAM_WORKFLOW_PASS_REQUIRED`、fake shell 执行 0 次）。

CUA 截图级视觉检查仍因应用授权超时未做；界面可见性由运行中的 `plugin_manager` active 行、当前主会话收到的新工具 schema / 阶段 3 协议、实际工具调用和上述运行时证据证明。

## 最终验收（对照 TASK.md 第 5 节）

| # | 验收标准 | 状态 | 证据 |
|---|---|---|---|
| 1 | 主 Agent 可委派 Architect 产出五段 TASK.md | 部分验证 | `verify-phase2.mjs` 真实 spawn Architect（preset+persona+model+toolset）；verification handoff prompt 包含五段结构要求；未让真实 LLM 端到端产出 TASK.md，测试用注入 completed 事件驱动状态机 |
| 2 | Guardian 可解析 pass/fail；fail 回上游；未通过不 commit | 已验证 | `verify-phase2.mjs` fail→上游循环；`workflow-core.test` 解析/回环；`verify-phase3.mjs` + `workflow-tools.test` 的 pre-execute 对 commit/tag/push/publish 强制 `TEAM_WORKFLOW_PASS_REQUIRED`，批准不能绕过 |
| 3 | Coder 实施、Guardian 终审 pass 后进入 Ops | 部分验证 | `verify-phase2.mjs` 完整双循环状态；`verify-phase3.mjs` 真实 spawn 各角色并走终审→release；未让真实 LLM 完成端到端实施与裁决（同 #1 说明） |
| 4 | 四角色人设、工具集、模型路由互不串 | 已验证 | 阶段 1 实时验证 + 阶段 3 角色 prompt assembly 验证：每个 child 只有自己工具/模型/memory-slice 哨兵 |
| 5 | 本地子代理续接、Guardian 复用 | 已验证 | 真实 spawn 一次 Guardian，随后 `send_message` 冷恢复同一 Session id；2 次启动事件、distinct id=1；不是常驻热进程（见限制） |
| 6 | 分流 gate：确定小 bug 走快路径 | 已验证 | 状态机单测 + `verify-phase2.mjs`：`mode=fast`、仅 spawn coder、reviewCount=0、architect/guardian handoff 被拒 |
| 7 | 记忆跨会话恢复：新会话取到项目背景、工作流状态、上次结论 | 已验证 | `verify-phase3.mjs` main2 在未调用任何工具时的首轮 system prompt memory-slice 包含项目哨兵、最近 workflow、completed、上次 PASS 摘要、TASK.md 版本；`team_read_memory` 恢复 snapshot |
| 8 | 循环有终止条件，超轮次或真修不动停下 | 已验证 | 上限制 3 轮并自动 `escalated`（状态机 + live gate）；`team_escalate` 手动停止；达到上限后 `team_handoff` 返回 gate closed |
| 9 | 对外发布前停下等一次性明确批准 | 部分验证（等价方式） | 真实 `tools/pre-execute` 硬拦截 → pending；真实 `approval.request` 由测试 answerer 返回 allowed-once 后仅执行一次、grant 消费；rejected 升级且执行计数不变；未由真人点击实际弹窗（当前会话权限是 never，需切 ask） |
| 10 | 可脱离本机 profile 独立安装到另一台 DSH 0.3.0-rc.5+ | 部分验证（等价） | 已打包并从 tarball 安装到全新隔离 profile 且完整 live 验证通过；**未在另一台物理机器或另一个 DSH 版本上实测**；跨机验证方式：复制 tgz 到目标机，在 Plugins→Add plugin 安装，再按本 README 的 `verify-phase3.mjs` 步骤验证 |

## Model Experience

主 Agent 的 system prompt 含协议段落（order 2900）和动态项目记忆+最近工作流状态（order 50）。每个角色子代理的 system prompt 含自己的 persona（order 0）和**只属于自己的**动态 memory-slice（order 50）；其工具集由预设与 scope restriction 决定，编排工具和兄弟角色工具不可见。gate 与 memory 工具结果都是紧凑 JSON；team_handoff 生成的自包含 prompt 追加到子代理会话。角色记忆切片 provider 每次组装读取共享 memory 文件，新会话尚未调用任何工具时即可拿到恢复上下文。

## Known Limitations and Deferred Work

- **HITL 分类是词法规则，不是沙箱**：`classifyShellCommand` 覆盖常见外部发布/危险命令，模型若换编码、别名或间接脚本可能绕过 pre-execute hook；仍需用户/部署的 sandbox 和权限策略。没有 active team workflow 时，普通非团队 shell 不在此 hook 范围。
- **真实审批弹窗依赖会话 approval policy 与 answerer**：当前实际 desktop 会话是 `never` / danger-full-access 时会自动 rejected；改成 `ask` 并连接回答 UI 才能被人类批准（不会绕过）。
- **真歧义 ask 仍是工具节点**：主 Agent 必须按协议调用 `team_ask_user`；分类语义是否“真歧义”不能由插件自动证明。若调用，它是真实阻塞 userQuestions.ask。
- **Guardian 是持久 Session 复用，不是常驻热进程**：DSH 本地 child 空闲后释放 live handle；`send_message` 冷恢复同一 Session id，不重新 spawn。
- **当前记忆的 compaction 是项目文件条目级**：每层 64 条、单条 2400 字符、去重和淘汰最旧；不是 DSH 对话 context compaction 的替代品。工作流快照只保留最近一个，新会话可读到它但不能自动继续旧 gate 轮次（需新 team_begin）。
- **硬 gate 未阻止直接绕过调用四个命名委派工具**：循环/交接 gate 仍是软协议 + `team_handoff`/自动事件统计；只有 shell 对外发布/危险操作是 pre-execute 硬拦截。
- **命名和路由依赖标准主预设**：复用 Guardian 需要主预设自带 `send_message`；默认模型目录只有 `deepseek-flash` / `deepseek-v4-pro`。
