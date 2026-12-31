# dsh-plugin-team-workflow

DeepSeek Harness（DSH）的四角色团队工作流插件。当前版本 **0.11.1**，兼容 DSH **0.4.0-rc.2**，四个阶段全部完成，并加入可配置 HITL 审批强度（`on` / `off` / `auto`）及 Plugins 图形化配置页、委派/续接硬 gate、完成后审批、静态共识 section / 动态记忆 runtime-context 拆分、token-aware 摘要记忆切片/相关性排序、自动 delta 续接、服务端 dispatch 委派、分页读取、跨进程文件锁、记忆语义、任务隔离与凭据脱敏加固。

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
|---|---|---|
| 方案通过（plan Guardian pass） | 项目记忆“方案通过”+ 摘要 + TASK.md 版本；工作流快照推进 |
| 终审通过（implementation Guardian pass） | 项目记忆“终审通过”+ 摘要 + TASK.md 版本 |
| 用户拍板（`team_ask_user` 回答、`team_request_approval` 结果） | 项目记忆“用户拍板 / 用户批准/拒绝”+ 工作流快照 `lastDecision` |
| 发布流程完成（Ops 完成、workflow completed） | 项目记忆“发布流程完成”+ TASK.md 版本 + 工作流快照 |

**防膨胀**：条目有 `createdAt` / `updatedAt` / `seenCount` / `source` / `tags`；相同文本按归一化指纹去重（更新而非追加）；每层最多 **64** 条、单条最多 **2400** 字符，每次写入执行 compaction 淘汰最旧条目并记录 `stats.pruned` / `lastCompactedAt`。

**按角色切片注入**（静态共识走 system-prompt section `team-workflow:memory-slice`，项目事实/工作流状态走 runtime context `team-workflow:memory-context`，只加载允许的层）：

| 角色 | 静态 section（团队共识） | 动态 runtime context |
|---|---|
| Architect | 全部团队共识 | 项目记忆（摘要） |
| Guardian | 仅 `review` 审查标准 | 工作流上次审查结论 / TASK.md 版本 |
| Coder | 仅 `implementation` 实施约定 | TASK.md 版本 / 待办（TASK.md 全文或增量另由 `team_handoff` 显式注入） |
| Ops | 仅 `release` + `tokens` | 无 |
| 主 Agent（新会话） | 空（避免重复） | 项目记忆 + 最近工作流状态 |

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
- 打包产物为 `dist/dsh-plugin-team-workflow-0.11.1.tgz`（`pnpm pack`）；tarball 只含运行时代码/资产/测试夹具/说明，不含 `node_modules`、`~/.dsh` 或本机绝对路径。运行时 `dependencies` 为空，`devDependencies` 只用于构建与测试，安装为 tarball 依赖时不会安装 devDependencies。

### 版本 0.5.0 的修复与加固

- **快路径语义修正**：fast path 完成只写 `trigger:fast-fix-completed`（“快路径完成，不是发布记录”），不再误写“发布流程完成 / trigger:release-completed”；慢路径 Ops 完成才写 release 触发。
- **任务隔离**：`team_begin` 记录当前根 `TASK.md` 的 baseline。慢路径第一轮 Architect 若看到 `TASK.md` 仍与 baseline 字节相同，判定为上一个任务遗留，不注入下游；Architect 重写后才生效。快路径不再继承旧 `TASK.md`，改为从本次 `title/request` 生成有限的“快路径任务简报”，提示词不会混入旧插件/旧任务规格。
- **技术栈检测**：除 workspace 根目录外，还汇总一层子目录里带 `package.json`/`tsconfig.json` 等 manifest 的子项目技术栈。
- **命名委派工具硬 gate**：`tools/pre-execute` 现在也拦截 `architect/guardian/coder/ops` 工具。必须存在当前 phase/round 的 `team_handoff`、`actionTool` 匹配、`name` 与 `prompt` 与 handoff 完全一致（带 SHA-256 摘要）、且只能消费一次；主 Agent 不能再绕过 `team_handoff` 直接 spawn 或修改交接 prompt。
- **凭据脱敏**：写入项目记忆/团队共识/自动沉淀前统一脱敏常见 GitHub token、`sk-` API key、AWS Access Key、Slack token、Bearer token 以及 `token=/password:` 形态，记录 `[REDACTED...]`，避免模型误把密钥写入持久化记忆。

### 版本 0.6.0：HITL 审批强度（hitl 三档）

`team-workflow-tools` 新增配置项 `hitl`，在 `cordis.patch.yml` 的 `team-workflow-tools.config` 设置，默认 `"on"`。`Config` 用零依赖 Standard Schema v1 校验，非法值在 Cordis 激活前报 `ValidationError`：

| hitl | 对外发布 / 危险 shell 命令 | approval policy 互动 |
|---|---|---|
| `"on"`（默认，保持 0.5.0 现状） | 一律硬拦截，写 pending，主 Agent 必须调用 `team_request_approval`；`never` 下 `approval.request` 返回 `rejected`，工作流会卡住/升级 | 不读取 policy；`never` 下不可执行 |
| `"off"` | **完全不进入审批**，直接放行；不写 pending、不调用 approval | 无论 `ask` / `never` 都放行；只适合完全信任 AI 的场景 |
| `"auto"` | 执行前读当前根 Session 的有效 approval policy：`never` 直接放行；`ask` 走正常审批（pending → `team_request_approval` → allowed-once/rejected） | 需要 approval 服务的只读 policy 查询，详见下文 |

**终审 pass 门槛不受 hitl 影响**：三个档位下，`git commit` / `git tag` / `git push` / 发布在实施阶段 Guardian 终审 pass 之前仍返回 `TEAM_WORKFLOW_PASS_REQUIRED`；`hitl: off` 和 `auto+never` 只跳过“审批”这一层，不跳过审查纪律。`hitl: on` 的现有行为与全部回归测试保持不变。

**auto 如何读取 policy（按 DSH 0.4.0-rc.2 的 `dsh-user-approval` 源码，接口与 0.3.0-rc.5 / 0.4.0-rc.1 一致）**：`ApprovalService` 没有公开的 `getEffectivePolicy(agent)` 方法，但公开了 `overrideOf(session)`（最近一次 `approval/policy` override，或缺省 `undefined`）和公开的 `config.policy`（部署默认值）。本插件按 `overrideOf(root.session) ?? config.policy ?? 'ask'` 在 pre-execute 时只读计算有效 policy；这是当前版本的可靠路径，`never → 直接放行`、`ask → 正常审批` 均按此判定。

**无只读接口时的 fallback 边界与误判风险**：如果未来或第三方 approval 服务既没有 `overrideOf` 也没有公开的 `config.policy`，`hitl: auto` 无法可靠区分 `never` 的“策略自动拒绝”和 answerer 的“用户主动拒绝”——两者 `approval.request` 都返回 `'rejected'`（`never` 由服务在 dispatch 前直接返回；human reject 也返回同一词表）。出于安全，fallback 不会把 `rejected` 当作信任放行，而是退化为正常 HITL 流程（写 pending，由 `team_request_approval` 调用 `approval.request`；`rejected` 使工作流升级为 `escalated`）。因此 fallback 下 `never` 可能仍被拦截（`auto` 表现得像 `on`），这是已知误判/降级风险；要真正达到 `never` 自动放行，请使用带有上述只读字段的 DSH 版本或显式使用 `hitl: "off"`。`approval.request` 的词表：`allowed-once`（唯一授权）、`rejected`（策略/用户/answerer 拒绝）、`cancelled`（signal abort）、`unavailable`（缺失/抛错/非法 answerer，fail-closed）。

### 版本 0.6.1：插件图形化配置

`team-workflow-tools.config.hitl` 现在不仅可在 `cordis.patch.yml` 修改，也出现在 DSH 的 Plugins 图形界面：

1. 打开侧栏 **Plugins / 插件**，进入已安装的 **dsh-plugin-team-workflow** 详情页。
2. 在该行 `team-workflow-tools` 右侧找到 **Configure / 配置** 按钮（由本 bundle 的浏览器半边注册 `plugins.row.config`，key 为 `dsh-plugin-team-workflow#team-workflow-tools`）。
3. 在配置页用下拉框选择 **on — 强制审批 / off — 信任放行 / auto — never 放行，ask 审批**。选择后立即保存到当前 profile 的配置覆盖层。
4. 该字段是 schemastery `.volatile()`：Host settings 暴露命名空间 `team-workflow-tools`，浏览器通过 `ctx.configForms` 写入 revision-fenced 的 `hitl` 路径，插件无需重启，下一次 pre-execute 即读取新值（测试 `volatile hitl config is re-read on every pre-execute call` 覆盖）。

实现细节：`workflow-tools` 的 `Config` 改为 `@deepseek-ai/schemastery` 的 `z.object({ hitl: z.union([...]).default('on').description(...).volatile() })`；这是 DSH settings 生成可编辑表单与 JSON schema（`Config.listConfigs` 返回 `status: schema`、字段带 `volatile: true`）所必需的。`@deepseek-ai/schemastery` 仅作为 devDependency 用于本地类型/测试，运行时由 DSH 宿主提供；新增根文件 `client.js` 用 `window.__ModuleLoader__.load` 注册浏览器配置页，纯 React 实现、跟随主题 CSS 变量、无额外运行时 npm 依赖。

### 版本 0.7.0：续接硬 gate、完成后审批与记忆切片预算

- **`send_message` 续接硬 gate**：`tools/pre-execute` 同样校验 `send_message`。在 active workflow 中，`agent` 必须等于最近 handoff 的 `targetName`、`message` 必须与 `prompt` 的 SHA-256 摘要完全一致；仅当 handoff 的 `actionTool === 'send_message'` 时才允许，且只能消费一次。主 Agent 不能绕过 handoff 直接用 `send_message` 给子代理发送自定义续接消息。无 active workflow 的普通 `send_message` 不受影响。
- **完成后仍可申请一次性审批**：此前 workflow 到 `completed` 后，`hitl: on`/`auto+ask` 下主 Agent 无法再执行或批准危险清理命令（`TEAM_HITL_GATE_CLOSED`）。现在 `completed` 状态仍可记录 pending、由 `team_request_approval` 调用真实 `approval.request`，`allowed-once` 后精确命令可执行一次；`rejected` 保持 `completed` 不改写为 `escalated`；`active` 状态下的旧行为（rejected 升级）不变。这修复了之前自测中“清理临时目录被自己硬 gate 拦住且无批准入口”的问题。
- **记忆切片预算**：`buildMemorySliceText` 的每个分组最多取最新 **24** 条、约 **6000** 字符（project / consensus / review / implementation / release / tokens 各自计算）；超出时按 `updatedAt`（其次 `createdAt`）保留最新条目，并在切片中注明省略条数，避免长期项目记忆无限膨胀。`team_read_memory` 仍返回完整存储。
- 同时保留 `hitl` 图形化配置页、volatile 热读取、三档终审 pass 门槛、凭据脱敏等 0.6.x 能力。

### 版本 0.8.0：跨进程文件锁与热切换修正

- 新增 [file-lock.ts](src/file-lock.ts)：不依赖第三方包的同步跨进程文件锁。通过 `open(..., 'wx')` 原子创建 `<target>.lock`，等待用 `Atomics.wait` 不忙等；超过 30 秒的陈旧锁自动回收，默认 15 秒超时抛错。保护的操作都是短同步 JSON 读改写。
- `team-memory.ts` 的 `addTeamMemory`、`bootstrapTeamMemory`、`syncWorkflowMemory`、`recordUserDecision` 全部在 memory 文件锁内完成 load → upsert → save；`team-approval.ts` 的 `recordPendingApproval`、`setApprovalOutcome`、`consumeApprovalGrant` 全部在 approvals 文件锁内完成读改写。写入仍用临时文件 + rename 原子替换。
- 跨进程 smoke：两个独立 Node 进程同时对同一 workspace 各写 20 条记忆，最终 40 条全部保留（A=20、B=20），无 `.lock` 残留。
- `subagent/end` 的 pending 审批守卫改为读取当前 `hitl` 配置：若运行中把 `hitl` 从 `on` 切到 `off` 或 `auto + never`，不会因为旧 pending 记录而卡住子代理完成。active 且 `on/ask` 时仍阻止跳过审批。

### 版本 0.9.0：记忆切片相关性排序

- `buildMemorySliceText` 不再只按更新时间取前 24 条。它从当前 workflow snapshot（title、上次审查摘要/issues、待办、最近用户拍板/升级）抽取查询 token：英文/数字词取长度 ≥2 的 token，中文按连续汉字的 bigram 切分；每个记忆条目按文本与 tags 命中这些 token 计分。
- 每个 slice 分组先按相关性、再按 `updatedAt`（其次 `createdAt`）排序，在 24 条 / 约 6000 字符预算内选取；选中后恢复时间顺序输出，保证 prompt 稳定、可读。匹配到的旧但重要条目可以优先于更新但与当前任务无关的条目；没有查询命中时退回原来的新近度顺序。
- 测试新增 `memory slice ranking keeps an older entry relevant to the active workflow ahead of newer unrelated entries`：在 30 条更新的无关条目中，较旧但含 `POW_UNIQUE` 的项目记忆仍进入切片，最旧的 6 条无关条目被省略。

### 版本 0.9.1：DSH 0.4.0-rc.1 兼容修复

- `engines.dsh` 从 `^0.3.0-rc.5` 更新为 `^0.4.0-rc.1`，解除 DSH 0.4.0-rc.1 对 bundle 的 `incompatible-version` 拒绝。
- 按 DSH 升级指南 `v0.4.0-alpha.1` / `v0.4.0-alpha.2` / `v0.4.0-alpha.3` 核对本插件使用面：插件不引用 `agentCarrier`、`agentLoop.create`、`ctx.timer`、`parentAgentOptionsForDelegation`、`workspace/follow`、`session/search`、`ctx.forge`、`agent/request-error` 或 `dsh-llm/types`；无用 `ctx.on(..., boolean)` prepend 简写；未使用 PTC/Computer Use/Forge/Auxiliary model/Workspace Files/Session Search/Transcript width 等变更面。此次修复为声明范围过窄（stale declaration），未发现需要迁移的运行时 API。
- 重新加载、测试、打包并 live 验证于 DSH 0.4.0-rc.1。

### 版本 0.10.0：记忆切片与 token 开销优化

- **Token-aware 摘要切片**：每个分组从“24 条 / 6000 字符全文”改为“最多 24 条 / 约 1200 tokens 的摘要”。CJK/全角字符按 1 token、ASCII 按 4 字符/token 估算；每条在 system prompt 中最多显示 220 字符预览，超长条目附 `{preview; full:<id>}`，完整内容仍在 `.dsh/team-workflow/memory.json`，可用 `team_read_memory` 读取。相关性排序、时间顺序输出和 24 条上限保留。
- **现有 child 续接默认 delta**：`team_handoff` 未显式传 `task_mode` 且该角色已有 child 时，自动使用 `delta`，并从最近 Guardian 结论/issues/lastError 生成紧凑的“本轮自动增量摘要”，不再重复发送整份 TASK.md；首次 spawn 仍强制/默认 `full`。显式 `task_mode` 与 `task_delta` 行为保留。
- **压缩 `team_status`**：`lastCompletion.summary` 仅返回前 600 字符（`summaryTruncated`、`summaryChars` 标注）；`lastReview.summary` 保留前 1200 字符并标注截断。完整状态仍保存在 session state 文件。
- **`team_read_memory` 分页/摘要**：新增 `limit`（默认 20，1–100）、`offset`（默认 0）、`detail`（`summary` 默认，240 字符截断；`full` 全文）；返回 `paging.layers.{project,consensus}` 的 `returned/total/hasMore`，避免一次性把全部记忆灌入主上下文。
- 测试增至 60 个，新增 token 预算/摘要预览、自动 delta 续接、`team_status` 截断、`team_read_memory` 分页与摘要用例。

### 版本 0.11.0：静态/动态记忆拆分与服务端 dispatch 委派

- **静态共识 section + 动态记忆 runtime context**：
  - 稳定的团队共识（Architect 全部共识、Guardian 审查标准、Coder 实施约定、Ops 发布/令牌约定）继续通过 `systemPrompt.section`（`team-workflow:memory-slice`，order 50，`interpolate:false`）注入；
  - 项目记忆、workflow snapshot、Guardian 上次结论、Coder TASK.md 状态改由 `systemPrompt.context`（`team-workflow:memory-context`，order 60，`interpolate:false`）注入，作为 sourced user-role runtime context；DSH 0.4.0-rc.1 的 `PromptPresentation.contexts` 携带该文本，不修改 system prompt 前缀；
  - Orchestrator 静态 section 为空，只注册动态 project + workflow context。
  - 解析到既有 `buildMemorySliceText` 仍保留为合并文本 API，用于兼容/测试；运行时改用 `buildMemoryStaticSection` + `buildMemoryDynamicContext`。
- **Extractive memory preview**：长条目超过 220 字符时，不再机械截取开头，而是在首个与当前 workflow 查询 token 命中的位置向前 60 字符取 220 字符窗口；无命中时仍取开头，并附 `{preview; full:<id>}`。
- **服务端 dispatch 委派（可选，`team_handoff({dispatch:true})`）**：
  - 插件在 `team_handoff` 内通过宿主 `ctx.tools.execute` 执行生成的 `action.tool`（带标准 tool-call id、完整 action.arguments），并只返回紧凑的 `dispatched/dispatchedTool/target/dispatchResult/nextStep`，**不把完整 TASK.md prompt 返回主 Agent 上下文**；
  - 内部执行仍经过 `tools/pre-execute` 的 role/prompt-hash/一次性 handoff 硬 gate，保持安全边界；
  - 默认 `dispatch:false` 保持旧行为并返回 `action`；缺少 `tools.execute` 的服务/测试可继续旧路径；协议文本推荐新会话默认 `team_handoff({ dispatch: true })`。
- 测试增至 63 个，新增 static/dynamic 拆分、相关性窗口预览、dispatch 调用与无 prompt 泄漏断言；live 验证脚本用真实 `team_handoff({dispatch:true})` 委派 Architect，校验无 prompt 泄漏并继续走完记忆/角色/HITL 流程。

### 版本 0.11.1：DSH 0.4.0-rc.2 兼容更新

- `engines.dsh` 从 `^0.4.0-rc.1` 更新为 `^0.4.0-rc.2`，以当前运行版本作为下界；插件启动、工具与动态记忆上下文均已验证可在 DSH 0.4.0-rc.2 使用。
- 阅读 `v0.4.0-rc.2` 升级指南：唯一变更是 POSIX 上 `write` / `apply_patch` / `ctx.fs.writeText` 新建文本文件默认权限从 0600 改为 0644（受 umask 限制）。本插件不调用 `ctx.fs.writeText`，不依赖新文件权限，也不在 POSIX 上创建凭据文件；无需迁移代码。`v0.4.0-alpha.1` / `alpha.2` / `alpha.3` 中先前核对未涉及的变更面仍不适用。
- 重新运行 63 个测试、打包并在隔离 profile 的 DSH 0.4.0-rc.2 中完成 live 回归。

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
| `client.js` | 浏览器半边：Plugins 行配置页（`plugins.row.config`），读写 volatile `hitl` |
| `scripts/build.mjs` | TS 类型剥离构建 + `tsc` 声明 |
| `scripts/verify-phase1.mjs` / `verify-phase2.mjs` / `verify-phase3.mjs` | 隔离 profile 的分阶段运行时验证 |
| `scripts/verify-phase3.mjs` | 自动沉淀、角色切片、新会话恢复、发布前拦截、allowed-once、rejected、ask 节点 |
| `test/*.test.mjs` | 58 个静态/单元/假宿主集成测试（新增切片相关性排序；以及跨进程文件锁、send_message 续接硬 gate、completed 后一次性审批、切片预算、hitl 配置校验与热更新、off/auto、三档终审 pass 门槛、记忆、切片、分类、approval、历史归档、委派硬 gate、脱敏、任务隔离、gate、diff、角色） |
| `test/results/phase*-live-verification.json` | 运行时证据 |
| `locale/en.json` / `locale/zh.json` / `icon.svg` | Plugins 标题、描述、图标 |

## 安装与使用

本插件已通过 `plugin_manager` 以本地目录 link 安装到 `desktop` profile（profile 的 `package.json` 依赖和 `dsh.profile.bundles` 持久化）。在运行中的 Host 里，`plugin_manager` 的 `list_plugins` 显示 `team-workflow`、四个 `team-*-tool`、`team-workflow-tools` 和四个预设 active。修改本地 `lib/` 后通过 `plugin_manager set_bundle` 重新启用刷新；当前主会话已收到更新后的编排工具 schema、阶段规则和 `AGENTS.md` 上下文。

### 另一台机器安装

前置：DSH **0.4.0-rc.2 或更高** 的 0.4.x 版本（`package.json` 的 `engines.dsh` 已声明为 `^0.4.0-rc.2`）、`git` 在 PATH 上（Guardian 的只读 `git_diff` 需要）。运行时不需 `npm install` 任何依赖。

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

得到 `dist/dsh-plugin-team-workflow-0.11.1.tgz`；将它复制到另一台机器后，在 DSH **Plugins → Add plugin** 选择该 tarball（或通过 `dsh plugin --profile <profile> add <tgz 路径>`）。本机已用**相同的 tarball 安装到隔离 profile** 做等价验证（见下方分发验证），tarball 内无 `node_modules`、无本机绝对路径、无 profile 状态文件。

### HITL 审批强度（on / off / auto）与把 approval 预设切到 ask

先按场景选择 `team-workflow-tools.config.hitl`：

1. **`hitl: "on"`（默认）**：希望每次都看到审批卡片并保留最强审计；必须在会话里使用 `ask` policy，否则 `never` 会确定性返回 `rejected`，Ops 的外发命令卡住。请按下面步骤把权限预设切到 `Workspace write` / `approval: ask`。
2. **`hitl: "off"`**：完全信任 AI、不需要任何外发审批；包括 `never` 预设下也直接放行 `git push` / `npm publish` / 危险命令。**不写 pending、不弹窗、不调用 approval**；终审 pass 门槛仍在。
3. **`hitl: "auto"`**：希望“`never` 信任放行、`ask` 严格审批”。在 `never` 预设下直接放行；把权限预设切到 `ask` 后，无需改插件配置，自动回到审批流程。这是推荐的全能档位。

切 `ask` 的步骤：

1. 在 DSH **权限预设** 下拉框（会话输入框旁）选择 **Workspace write / 工作区内修改**（`workspace-write` + `approval: ask`）；或创建/编辑自定义权限预设，把 `approval` 设为 `ask`。也可在输入框发送 `/permission workspace-write`。
2. 确认当前桌面客户端连接着 answers（Web/Desktop 正常自带 approval 卡片）；无人应答、超时或 `never` 都按 fail-closed 处理，不会放行。`hitl: auto` 下，`never` 则直接放行。
3. `hitl: on` 或 `auto + ask` 时，让 Ops 执行 `git push` / `npm publish` 等，pre-execute 返回 `TEAM_HITL_APPROVAL_REQUIRED`；主 Agent 调 `team_request_approval` 后界面出现一次性批准卡片。用户批准（`allowed-once`）后主 Agent 再次 `team_handoff`，让同一角色重试精确命令；批准只生效一次；用户拒绝（`rejected`）工作流升级为 `escalated`。

当前 desktop 的 `danger-full-access` 预设是 `approval: never`：要和真人审批弹窗交互请切 `Workspace write`；若希望保持 `never` 又不切预设，选 `hitl: auto`（`never` 自动放行）或 `hitl: off`（信任放行）。修改 `hitl` 需修改 `cordis.patch.yml` 后重新加载 bundle；插件不会绕过终审 pass 门槛。

主 Agent 流程：

1. 任务开始先 `team_begin(...)`；它自动采集项目背景/技术栈/目录结构、默认共识和 workflow snapshot。普通问答无需启用。
2. 每次动作前看 `team_status` 的 `nextRole`、`pendingApprovals`、`lastError`；默认调用 `team_handoff({ dispatch: true })` 让插件内部执行委派并只返回紧凑结果；若返回 `action` 则原样调用。
3. 新会话开局已通过静态 `team-workflow:memory-slice` + 动态 `team-workflow:memory-context` 获得团队共识、项目记忆和最近工作流状态；需要细节用 `team_read_memory`（支持分页和摘要/全文）。
4. 遇到 shell 命令被 `TEAM_HITL_APPROVAL_REQUIRED` 拦截时，不重试；调用 `team_request_approval({approval_id})` 等用户决定。批准后再次 `team_handoff`，把同一角色重试精确命令；拒绝则停止上报。
5. 真歧义用 `team_ask_user` 提问并等待；用户回答会自动写入记忆。

## 验证

```sh
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
```

本次结果：**63 / 63 测试通过**；build / typecheck 通过。

隔离 base-only profile 的 `verify-phase3.mjs`（已有 `test/results/phase3-live-verification.json`）结果：

- `team_begin` 自动写入 5 条项目记忆（背景、TypeScript 技术栈、src 目录结构、项目根目录等）与 9 条共识（4 个默认类别 + 测试哨兵）；
- 通过真实角色工具 spawn 四个角色并读取其真实 prompt assembly：四角色 `team-workflow:memory-slice` 都在 order 50；Architect 有 project+consensus、Guardian 有 review+上次结论、Coder 有 implementation+TASK.md 状态、Ops 有 release+tokens；哨兵互不串（如 Guardian 不含项目/实施/发布/令牌/general 哨兵，Ops 不含项目/审查/实施/general 哨兵）；
- 方案通过 / 终审通过 / 发布流程完成分别自动写入 `trigger:plan-passed` / `trigger:final-review-passed` / `trigger:release-completed` 项目记忆并更新 workflow snapshot；
- 新建第二个主 Session（同 workspace，不同 Session id），在任何工具调用前组装其首轮 system prompt：`memory-slice` 含 `PROJECT_SENTINEL_P3`、`最近工作流状态`、`completed`、前一个 workflow 标题和 `PASS_SUMMARY_SENTINEL`；`team_read_memory` 也恢复出 workflow snapshot；
- 通过 fake shell 工具经真实 `tools/pre-execute` 管线：`git push origin main` 在批准前返回 `TEAM_HITL_APPROVAL_REQUIRED`，**fake shell 执行计数 0**；`team_status.pendingApprovals` 出现；调用真实 `approval.request` 并由测试 answerer 返回 `allowed-once` 后，`team_handoff` 的 prompt 附加精确批准命令，重试命令通过 hook、**执行计数 1**、grant 被消费；再次 `npm publish` 被重新拦截；answerer 返回 `rejected` 后状态 `escalated`、`escalation.reason='approval_rejected'`、执行计数仍为 1；
- `team_ask_user` 经真实 `userQuestions.ask`（测试 answerer）返回“方案 A”，项目记忆自动出现“用户拍板 … → 方案 A”。

完整结果：[test/results/phase3-live-verification.json](<C:/Users/Administrator/Documents/deepseek-harness/default-workspace/dsh-plugin-team-workflow/test/results/phase3-live-verification.json>)。

**分发等价验证**：`pnpm pack` 生成的 `dist/dsh-plugin-team-workflow-0.11.1.tgz` 经 `tar -tzf` 检查包含 `lib/`、`src/`、`client.js`、`cordis.patch.yml`、`locale/`、`icon.svg`、README、测试和 scripts，**不含 `node_modules`、`.dsh/` 状态或本机绝对路径**。在隔离 profile 中用 `"dsh-plugin-team-workflow": "file:./dsh-plugin-team-workflow-0.11.1.tgz"` 安装（pnpm 提取出的真实包副本，非 workspace link），再完整运行本 README 描述的 `verify-phase3.mjs`，全部通过；结果为 [test/results/phase11_1-distribution-live-verification.json](<C:/Users/Administrator/Documents/deepseek-harness/default-workspace/dsh-plugin-team-workflow/test/results/phase11_1-distribution-live-verification.json>)。`verify-phase3.mjs` 的慢路径会先放一个陈旧的根 `TASK.md` 哨兵，确认它被 baseline 判定忽略，再写新 TASK；同时继续验证终审 pass 门槛（`beforeFinalPass.reason=TEAM_WORKFLOW_PASS_REQUIRED`、fake shell 执行 0 次）以及 `dispatch:true` 服务端委派无 prompt 泄漏。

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
| 10 | 可脱离本机 profile 独立安装到另一台 DSH 0.4.0-rc.2+ | 部分验证（等价） | 已打包并从 tarball 安装到隔离 profile 且完整 live 验证通过；**未在另一台物理机器或另一个 DSH 版本上实测**；跨机验证方式：复制 tgz 到目标机，在 Plugins→Add plugin 安装，再按本 README 的 `verify-phase3.mjs` 步骤验证 |

## Model Experience

主 Agent 的 system prompt 含协议段落（order 2900）和动态项目记忆+最近工作流状态（order 50）。每个角色子代理的 system prompt 含自己的 persona（order 0）和**只属于自己的**动态 memory-slice（order 50）；其工具集由预设与 scope restriction 决定，编排工具和兄弟角色工具不可见。gate 与 memory 工具结果都是紧凑 JSON；team_handoff 生成的自包含 prompt 追加到子代理会话。角色记忆切片 provider 每次组装读取共享 memory 文件，新会话尚未调用任何工具时即可拿到恢复上下文。

## Known Limitations and Deferred Work

- **HITL 分类是词法规则，不是沙箱**：`classifyShellCommand` 覆盖常见外部发布/危险命令，模型若换编码、别名或间接脚本可能绕过 pre-execute hook；仍需用户/部署的 sandbox 和权限策略。没有 active team workflow 时，普通非团队 shell 不在此 hook 范围。
- **真实审批弹窗依赖会话 approval policy 与 answerer**：当前实际 desktop 会话是 `never` / danger-full-access 时会自动 rejected；改成 `ask` 并连接回答 UI 才能被人类批准（不会绕过）。
- **真歧义 ask 仍是工具节点**：主 Agent 必须按协议调用 `team_ask_user`；分类语义是否“真歧义”不能由插件自动证明。若调用，它是真实阻塞 userQuestions.ask。
- **Guardian 是持久 Session 复用，不是常驻热进程**：DSH 本地 child 空闲后释放 live handle；`send_message` 冷恢复同一 Session id，不重新 spawn。
- **当前记忆的 compaction 是项目文件条目级**：每层 64 条、单条 2400 字符、去重和淘汰最旧；不是 DSH 对话 context compaction 的替代品。工作流快照只保留最近一个，新会话可读到它但不能自动继续旧 gate 轮次（需新 team_begin）。
- **命名委派与 `send_message` 均已加硬 gate**：`architect/guardian/coder/ops` 和 `send_message` 都强制匹配当前 phase/round 的唯一、未消费 handoff；`send_message` 校验目标 child 与消息摘要。仅在没有 active workflow 的普通对话中直接 `send_message` 不受影响。
- **并发锁已覆盖 memory.json / approvals.json 的读改写**，但每个 main session 的 state 文件仍是按 session 独立原子写；同一 session 被多个独立进程同时驱动不在保证范围内。锁采用 30 秒陈旧回收，持有锁超过 30 秒的长操作未设计。
- **记忆切片已加数量/token 预算、摘要预览与词法相关性排序**：每组最多 24 条约 1200 tokens 的摘要（单条预览 220 字符），优先匹配当前 workflow 的标题/审查/待办/用户决策 token；仍没有向量语义检索或自动摘要，同义改写或未被词法命中的旧条目可能被省略（完整存储仍可用 `team_read_memory` 分页/全文查询）。
- **命名和路由依赖标准主预设**：复用 Guardian 需要主预设自带 `send_message`；默认模型目录只有 `deepseek-flash` / `deepseek-v4-pro`。
