# TASK.md — DSH 团队工作流插件（dsh-plugin-team-workflow）

## 1. 需求概述

为 DeepSeek Harness（DSH，本机 v0.3.0-rc.5，Cordis 插件系统）开发一个 Cordis 插件，复刻用户在 HanaAgent 中配置的多角色团队工作流，并内置团队记忆优化与工作流效率优化。

复刻对象（HanaAgent 现有工作流形态）：

- 四角色：Architect（出方案）→ Guardian（审查）→ Coder（实施）→ Ops（发布）
- 流转载体：TASK.md（需求概述 → 技术选型 → 模块设计 → 任务拆分 → 验收标准）
- 两段循环：
  - 方案阶段：while(不通过){ Architect 出/修方案；Guardian 审 }
  - 实施阶段：while(不通过){ Coder 实施/修；Guardian 审 }
- 纪律：确定的 bug 直接修（快路径）；只有需拍板或真修不动才停下（人机交互点）

DSH 落地形态：主 Agent 作为编排中枢，通过委派工具调度四个子代理角色，以 TASK.md 为交接载体，实现可续接的循环审查。

## 2. 技术选型与理由

| 决策点 | 选择 | 理由 | 备选 |
|---|---|---|---|
| 插件形态 | 独立 Cordis 插件包 `dsh-plugin-team-workflow` | 可分发、可复用、可热更新，符合"插件"字面；内部复用现成 seam，不重造底层 | 纯 profile 配置（非插件，不可独立分发） |
| 角色人设 | `dsh-persona` 的 `prefix` | 官方角色注入机制，渲染为系统提示词第 0 段 | 手写 systemPrompt.section |
| 角色隔离 | `dsh-agent-preset`（4 个 preset） | 每角色独立人设 + 工具集 + 模型路由，声明式 | 全局挂 persona（角色间工具串扰） |
| 委派入口 | `dsh-tool-subagent` × 4 实例 | 每角色一个命名工具（architect/guardian/coder/ops），模型不易选错 | 单工具 + 参数选角色 |
| 子代理后端 | `spawn-in-process`（默认） | 可续接、可驻留复用，是循环审查与效率优化的前提 | `claude-code`（一次性执行，可选切换，见决策记录） |
| 流转协议 | `systemPrompt.section()` + AGENTS.md | 官方规则注入通道 | workflow 编排脚本（可选补充） |
| 记忆 | Memory seam（section provider + tool） | 官方持久化机制，跨会话保留 | 仅 AGENTS.md 静态文件 |
| 审查 gate | 软 gate 先跑通，硬 gate（hook）P1 可选 | 先验证流程，再加固；不一次到位 | — |
| 人机交互 | `approval` / `ask` | 对应"需拍板才停"的纪律 | 主 Agent 自行判断（不可靠） |

## 3. 模块设计

### M1 角色模块
4 个 agent preset：`architect` / `guardian` / `coder` / `ops`，各自 `dsh-persona`（prefix）+ 差异化工具集 + 模型路由。

- persona 文案要点：
  - Architect：结构化方案、模块划分、技术选型带理由、任务标优先级依赖
  - Guardian：按验收标准审查、只给 pass/fail 结构化结论、不越界改代码
  - Coder：按 TASK.md 最小完整改动落地、跑测试验证、不擅自扩大范围
  - Ops：生成发布清单、触发本地命令、对外发布前停下确认
- 工具集差异化：coder/ops 挂 bash/fs/git；guardian 挂读取 + diff；architect 挂读取 + 写入
- 模型路由：architect/guardian 用 `deepseek-v4-pro`（推理/审查），coder 用强模型，ops 用 `deepseek-flash`

### M2 委派模块
4 个 `dsh-tool-subagent` 实例，`toolName` = architect/guardian/coder/ops，各绑定 `provider: spawn` + 对应 `agentPreset`。

- Guardian 实例配置驻留复用（审查完不销毁，`send_message` 续接）
- 主 Agent 通过这 4 个命名工具委派

### M3 协议模块（交接协议 + 循环 gate）
- TASK.md 五段格式模板（作为 skill 或 section 常量注入）
- 交接协议：每次委派必须注入「TASK.md 全文/增量 + 上一步审查结论 + 该角色所需记忆切片」；DSH 子代理独立上下文，交接全靠显式注入
- 审查意见结构化：Guardian 输出 `{ verdict: pass|fail, issues: [{ section, severity, comment }], summary }`，循环靠 verdict 触发
- 循环 gate：不通过 → 回上游；终止条件：每阶段最多 N 轮（默认 3），超限或"真修不动"→ 停下上报
- 分流 gate：确定的小 bug → 快路径（直接 coder 修，跳过完整流程）；新需求/不确定/影响外部 → 慢路径（完整四角色 + 双循环）

### M4 记忆模块（团队记忆优化）
三层记忆：

| 层 | 内容 | 载体 |
|---|---|---|
| 项目记忆 | 项目背景、技术栈、既定决策、目录结构 | Memory + 项目级 AGENTS.md |
| 工作流状态 | 当前阶段、TASK.md 版本、上次审查结论、待办 | 持久化 state（跨会话恢复） |
| 团队共识 | 审查标准、编码规范、签名/发布约定、既定纪律 | Memory 固定分区 |

- 沉淀触发（自动，不靠模型自觉）：方案通过 / 终审通过 / 用户拍板 / 发布完成
- 切片注入：Architect 注入项目记忆+共识；Guardian 注入审查标准+上次结论；Coder 注入实施约定+TASK.md；Ops 注入发布规范+令牌位置约定
- 防膨胀：compaction seam + 条目时间戳 + 去重

### M5 效率模块（工作流效率优化）
- 分流 gate（快慢路径，第一杠杆）
- 子代理驻留复用（Guardian 驻留，循环审查最省法）
- 增量交接（只传意见清单 + 定位，不全量重传）
- 并行（独立子任务并行，审查多维并行；不盲目并行，仅无依赖处）
- 模型分层路由（flash/pro 分流）

### M6 人机交互模块
Human-in-the-loop 节点：危险操作、对外发布、真歧义 → `approval`/`ask` 停下等用户。

### M7 项目规则模块
AGENTS.md：承载"确定 bug 直接修""未通过不 commit""只追加不删改"等硬规则。

## 4. 任务列表（优先级 + 依赖）

- **P0-1** 插件包骨架（package.json / tsconfig / src，按 adding-a-package.md）— 依赖：无
- **P0-2** 角色模块 M1（4 preset + persona + 模型路由）— 依赖 P0-1
- **P0-3** 委派模块 M2（4 tool-subagent + Guardian 驻留复用）— 依赖 P0-2
- **P0-4** 协议模块 M3（交接协议 + TASK.md 格式 + 循环 gate + 分流 gate）— 依赖 P0-1
- **P0-5** 项目规则 M7（AGENTS.md）— 依赖 P0-4
- **P1-1** 记忆模块 M4（三层 + 沉淀触发 + 切片注入）— 依赖 P0-4
- **P1-2** 人机交互 M6（approval/ask 节点）— 依赖 P0-4
- **P1-3** 硬 gate（hook 拦截升级）— 依赖 P0-3/P0-4，可选
- **P1-4** 子代理控制工具（tool-subagent-control，等待/中断）— 依赖 P0-3
- **P2** 打包分发（装入 profile + 跨机安装验证）— 依赖 P0/P1 全过

## 5. 验收标准

1. 主 Agent 收到需求后，能委派 architect 产出结构化 TASK.md（五段齐全）。
2. guardian 对方案/代码给出可解析的 pass/fail 结论 + 意见清单；fail 时流转回上游，形成可观察的循环，未通过不 commit 收口。
3. coder 按 TASK.md 实施，guardian 终审通过后进入 ops 阶段。
4. 四个角色的人设、工具集、模型路由互不串扰。
5. 本地子代理支持续接（改完送回同一子代理继续审，不重新 spawn）。
6. 分流 gate 生效：确定的小 bug 走快路径，不触发完整流程。
7. 记忆跨会话可恢复：新会话开局能取到项目背景、工作流状态、上次审查结论。
8. 循环有终止条件：超轮次或"真修不动"停下上报，不死循环。
9. 对外发布前停下等人机确认。
10. 插件可脱离本机 profile 独立安装到另一台 DSH。

## 6. 决策记录（默认决策，可改）

- **Coder 后端 = `spawn-in-process`**：保证续接复用与效率优化成立。若坚持用 Claude Code CLI，切 `claude-code` provider，但续接降级为重新 spawn、每次新上下文，循环审查成本上升。
- **审查 gate = 软 gate 先跑通**，硬 gate（hook 拦截）作为 P1-3 可选增强，主体跑通后迭代加固。
- **Ops 落地 = 生成发布清单 + 触发本地命令（git tag / 签名）**；对外发布（push / Release）为 Human-in-the-loop 节点。
- **工作流范围 = 四角色 + TASK.md + 循环**（已确认）。

## 7. 不确定点（实施时需核对）

- `dsh.profile.bundles` 如何加入自定义插件包（bundle patch 或 pnpm workspace link），需按 adding-a-package.md / extension-cookbook.md 实测。
- `dsh-persona` / `dsh-tool-subagent` / `dsh-agent-preset` 的完整 config schema，需按 docs/config-catalog.md 核对。
- Memory seam 的持久化后端默认实现，需确认开箱可用还是需额外挂载。
