<p align="center">
  <a href="https://github.com/Dqz00116/opencode-solo">
    <picture>
      <source srcset="./assets/logo-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="./assets/logo-light.svg" media="(prefers-color-scheme: light)">
      <img src="./assets/logo-light.svg" width="128" height="128" alt="opencode-solo">
    </picture>
  </a>
</p>
<p align="center">为 <a href="https://opencode.ai">opencode</a> 设计的 4 代理闭环编排器 + OpenCode V2 插件。</p>
<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-3.0.0--preview-8b5cf6?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" />
  <img alt="Platform" src="https://img.shields.io/badge/platform-opencode%20v2-38bdf8?style=flat-square" />
</p>

<p align="center">
  <a href="./README.md">English</a> |
  <a href="./README.zh-CN.md">简体中文</a>
</p>

> [!WARNING]
> **重大重构预览 —— Solo v3.0-preview。** 当前分支是彻底的代理拓扑 + OpenCode V2 插件重构，正基于真实会话遥测进行验证，属于预览版，不是最终发布版。
>
> **继续使用 / 回滚到纯 Markdown 的 Solo v2：** 执行 `git checkout v2-legacy`（或已发布标签 `v2.0.0`）。`v2-legacy` 完整保留 v2 多模态/退役 observer 的最终状态，不需要插件或 `bun`。

---

### v3.0-preview 变化

Solo v2 是主要针对 SWE-bench 单 bug 任务调校的 11 文件提示词包。在研究了 **7,480 个真实会话**（覆盖 **Windows UE/SVN 游戏工程** 与 **Linux Python/TS/GPU/研究任务**）后，发现真正的问题主要是机械性的，而不是提示词问题：

- PowerShell 黑名单与合法管道（`Select-String`、`Get-Content -Tail`）冲突，代理转而使用 `python -c`、`cat` 等绕过方式。
- 重复整文件读取浪费上下文；worker 重复读取了 recon 已经看过的内容。
- worker 声称修改了文件但实际为 `0` 字节变更，并且仅凭编译通过就宣布成功。
- SVN/非 git 工程缺少与 VCS 无关的回滚；配置文件大规模删行无人察觉。
- `svn commit` / `git push` / `.uasset` / `.umap` 删除可能静默发生。
- 伪造/无效的 `sessionID: "ses"` 会导致 `Subagent session not found`，而不是干净冷启动。
- 只读代理仍可能执行修改工程文件的 shell 命令。
- 未重定向 stdio 的后台守护进程泄漏 FD，导致工具调用挂死。
- 单 GPU 本地请求排队抖动，而不是立即溢出到云端。

Solo v3 通过 **正交的 4 代理拓扑 + 机械化插件护栏** 解决：

```
solo (主编排器)
 ├── recon    只读证据侦察（LSP 优先 + 视觉/网页）
 ├── worker   有界执行器（<=3 文件、有状态内循环）
 └── auditor  零理由盲审（solo_verdict 闭环）
```

### 4 代理拓扑

| 代理 | 模式 | 职责 | 关键边界 |
|---|---|---|---|
| `solo` | primary | 闭环控制器：5 层 Oracle 阶梯、弹性 L0-L3 路由、快照回执、停止/回滚决策 | 不直接改文件、不用裸 shell；仅用 `solo_*` 工具 + 子代理 |
| `recon` | subagent (12 步) | LSP 优先的只读代码/视觉/网页侦察；调用 `solo_evidence` 产出精确切片 + SHA-256 | 机械只读；任何位置禁止重定向/`tee`/`sed -i`/`rm`/写入 |
| `worker` | subagent (15 步) | 读取预注入 `ContextSlice`，最小编辑，LSP/lint + 局部测试，最多 3 次微修复 | 每次 <=3 文件；发现证据冲突立即 `EVIDENCE_CONFLICT` 停止 |
| `auditor` | subagent (10 步) | 盲审：`adversarial`、`semantic_contract`（T2-T4 无测试必选）、`citation_audit`；最终 `solo_verdict` | 忽略 worker 理由；探针脚本仅允许 `/tmp/opencode` 或系统临时 `opencode` 目录 |

所有 agent 文件均使用 OpenCode V2 原生 frontmatter（`mode`、`steps`、有序 `permissions` 规则），无 v1 遗留键，无已退役的 `explore`/`editor`/`verify`/`reviewer`/`general`/`observer`/research 代理。

### 5 层 Oracle 阶梯

| 层级 | Oracle | 关闭条件 |
|---|---|---|
| `T1_DIFF_TEST` | 测试/差异/金标准输出 | 目标测试原始输出通过且无回归 |
| `T2_STATIC_CONTRACT` | 编译/LSP/类型/schema | 静态检查通过 **且** `auditor` 执行 `semantic_contract` |
| `T3_RUNTIME_PROBE` | 局部运行时/MCP/shell 探针 | 探针命令 + 原始输出；覆盖失败路径 |
| `T4_VISUAL_DIFF` | 多模态视觉对比 | 直接读取参考与渲染产物 + auditor 裁决 |
| `T5_HUMAN_DIAGNOSTIC` | 先探针后提问 | 先做最小非变异探针，再提出有证据的具体问题 |

T2-T4 仅编译通过不能关闭，必须有 auditor 裁决；胜负只由 `solo_check` 原始输出与磁盘回执决定，绝不采信 worker 自述。

### OpenCode V2 插件（`src/`）

本包导出 `@opencode/plugin` V2 Promise API 插件（`id: "opencode-solo"`），提供 6 个 `solo_*` 命名空间工具与机械钩子：

- **`solo_peek`** — 精确读取 `<=80` 行窗口；每用户轮次最多 **3 次**；第 4 次被阻断并提示改派 `@recon`；禁止读取 `.env` 秘密文件。
- **`solo_check`** — 安全执行验证命令（关闭 stdin、超时强杀），内存内 `filter_pattern` + `tail_lines` 过滤（替代被禁管道），FD 泄漏保护、高危互锁、失败签名跟踪。
- **`solo_snapshot`** — 与 VCS 无关的字节级 SHA-256 捕获/校验/回滚（支持 SVN 或非 VCS 目录）；标记 `ZERO_FILE_MUTATION` 与 `MASS_DELETION_WARNING`。
- **`solo_evidence`** — 从磁盘精确抽取 `[start_line..end_line]` 切片与 SHA-256，生成 `EvidencePacket`。
- **`solo_verdict`** — schema 校验的盲审裁决（`adversarial` | `semantic_contract` | `citation_audit`，`PASS` | `FAIL` | `PARTIAL`）。
- **`solo_status`** — 紧凑 DAG 进度看板（阶段、oracle 层级、证据、快照、熔断、裁决）。

`setup` 注册的钩子：

- `ctx.tool.transform` — 同步/可重放工具注册。
- `ctx.tool.hook("execute.before")` — recon/auditor shell 沙箱、`subagent` 调用无效 `sessionID` 清洗（移除幻觉 `"ses"`/非子会话 ID 并加警告）、编辑前快照、向冷启动 worker 注入 `ContextSlice`、auditor 盲审信封、高危互锁、守护进程保护。
- `ctx.tool.hook("execute.after")` — 登记子会话 ID；向 worker 结果追加 `[RUNTIME_RECEIPT]`（含 `ZERO_FILE_MUTATION` / `MASS_DELETION_WARNING` / `[CIRCUIT_BREAKER: STALLED_GRADIENT]`）。
- `ctx.permission.hook("evaluate")` — `recon` 只读拒绝；`auditor` 仅允许临时目录写入；未获用户明确授权时高危 VCS 提交/推送与 `.uasset`/`.umap` 删除评估为 `ask`。
- `ctx.session.hook("context")` — 跟踪上下文深度用于溢出路由。
- `ctx.session.hook("prompt")` — 重置 `solo_peek` 配额并记录用户明确 VCS 授权。
- `ctx.session.hook("experimental.model.resolve")` — 本地优先信号量溢出路由（`maxInflight: 1`，不排队；健康探针失败转云端；worker >=2 次失败升级强模型）。
- `ctx.session.hook("experimental.idle")` — 释放本地 GPU 槽位。
- `ctx.shell.hook("create.before")` — 拒绝未分离 stdio 的后台守护进程启动。

### 快速开始（v3.0-preview）

环境要求：[opencode](https://opencode.ai) **v2.5+**，[bun](https://bun.sh) 1.4+ 用于插件构建/测试。

**1. 克隆并安装插件依赖**

```bash
git clone https://github.com/Dqz00116/opencode-solo.git
cd opencode-solo
bun install
```

**2. 安装 4 个 agent 文件**

```bash
mkdir -p ~/.config/opencode/agent
cp agent/*.md ~/.config/opencode/agent/
```

Windows PowerShell：

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\opencode\agent" | Out-Null
Copy-Item agent\*.md "$env:USERPROFILE\.config\opencode\agent\"
```

如从 v2 升级，请删除退役 agent 文件以避免幽灵代理：

```bash
rm -f ~/.config/opencode/agent/{explore,editor,verify,reviewer,general,observer,research,survey,scout,critic,writer}.md
```

**3. 配置 `opencode.jsonc`**

将 [`opencode.jsonc.example`](./opencode.jsonc.example) 复制到 `~/.config/opencode/opencode.jsonc`，替换占位模型。示例包含：

- `"plugins"`：`opencode-solo` 条目（对象形式可传 `options`，如 `localSpillover`）
- `"agents"`：仅包含 `solo`、`recon`、`worker`、`auditor`

本地检出加载可使用对象形式传入目录：

```jsonc
"plugins": [
  { "package": "./path/to/opencode-solo", "options": {} }
]
```

**4. 可选：本地优先 GPU 溢出路由**

通过 `localSpillover` 插件选项将第 1 个符合条件的 `recon`/`worker` 请求路由到健康的本地模型，并立即将并发请求溢出到云端回退（不排队）：

```jsonc
"plugins": [
  {
    "package": "opencode-solo",
    "options": {
      "localSpillover": {
        "enabled": true,
        "healthUrl": "http://127.0.0.1:8006/health",
        "healthTimeoutMs": 150,
        "maxInflight": 1,
        "maxContextMessages": 80,
        "agents": ["recon", "worker"],
        "localModel": { "providerID": "local", "modelID": "local-model", "variant": "high" },
        "fallbackModel": { "providerID": "your-provider", "modelID": "fast-model", "variant": "max" },
        "escalationModel": { "providerID": "your-provider", "modelID": "strong-model", "variant": "max" }
      }
    }
  }
]
```

**5. 启动 opencode 并选择 `solo` agent。**

### 测试与类型检查

```bash
bun test          # 不变量 + 插件钩子契约 + 10 个实证回归场景
bunx tsc --noEmit # 类型检查门禁
```

### 文件结构

```
agent/
├── solo.md      主编排器——Oracle 阶梯、L0-L3 路由、回执
├── recon.md     只读证据侦察——LSP 优先、solo_evidence 切片
├── worker.md    有界执行器——<=3 文件、有状态内循环
└── auditor.md   零理由盲审——solo_verdict 闭环
src/
├── index.ts     Plugin.define("opencode-solo") + 钩子接线
├── tools.ts     6 个 solo_* 工具
├── safety.ts    只读、auditor 临时沙箱、高危互锁、守护进程 FD 保护
├── snapshot.ts  与 VCS 无关的 SHA-256 字节快照 + 原子回滚 + 大规模删除检测
├── state.ts     窥视配额、证据包、子会话登记、熔断器
├── router.ts    本地优先信号量溢出路由 + 健康探针
└── types.ts     共享类型
tests/           不变量、插件钩子契约、R1-R10 回归
opencode.jsonc.example
```

### 版本线

- `main` —— 原版 v1 兼容提示词包
- `v2` / `v2-legacy` / 标签 `v2.0.0` —— 纯 Markdown v2 版本线（退役 observer，多模态直接读取）
- `v3` / 当前预览 —— 插件 + 4 代理拓扑（`3.0.0-preview`）
