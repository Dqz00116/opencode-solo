<p align="center">
  <a href="https://github.com/Dqz00116/opencode-solo">
    <picture>
      <source srcset="./assets/logo-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="./assets/logo-light.svg" media="(prefers-color-scheme: light)">
      <img src="./assets/logo-light.svg" width="128" height="128" alt="opencode-solo">
    </picture>
  </a>
</p>
<p align="center">面向 <a href="https://opencode.ai">opencode</a> 的闭环多代理运行时。</p>
<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-3.0.0--preview-8b5cf6?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" />
  <img alt="OpenCode" src="https://img.shields.io/badge/opencode-v2.5%2B-38bdf8?style=flat-square" />
</p>
<p align="center">
  <a href="./README.md">English</a> |
  <a href="./README.zh-CN.md">简体中文</a>
</p>

> [!NOTE]
> **Solo 3.0（`3.0.0-preview`）** 是一次自底向上的架构重构，目前处于预览试用阶段。
> 如需历史纯提示词版本（`v2.x` / `v1.x`），请前往 [**Releases**](https://github.com/Dqz00116/opencode-solo/releases) 下载。

## 核心特性

- **原始执行与 SHA-256 磁盘回执优先** — 闭环只认原始命令输出与字节级磁盘回执，绝不轻信代理自述。
- **4 个正交代理** — `solo`、`recon`、`worker`、`auditor` 严格分离职责，并采用无理由盲审机制。
- **5 层 Oracle 阶梯（`T1`–`T5`）** — 统一覆盖高测试覆盖仓库、重编译大型工程、运行时探针与多模态 UI 校验。
- **机械化运行时护栏** — 支持 Git/SVN/非 VCS 的字节级原子回滚、预加载代码切片、只读/临时沙箱，以及提交与二进制资产互锁。

## 架构设计

```mermaid
flowchart LR
  User(["用户任务"]) --> Solo["solo<br/>主编排器"]

  Solo -->|"1. 侦察"| Recon["recon<br/>只读证据侦察"]
  Recon -->|"solo_evidence<br/>代码切片 + Oracle T1-T5"| Plugin[["opencode-solo<br/>运行时插件"]]

  Solo -->|"2. 执行 (<=3 文件)"| Worker["worker<br/>有界内循环"]
  Plugin -.->|"预加载切片 +<br/>SHA-256 快照"| Worker
  Worker -->|"磁盘回执 +<br/>solo_check"| Plugin

  Solo -->|"3. 盲审"| Auditor["auditor<br/>零理由盲审"]
  Auditor -->|"solo_verdict<br/>PASS / FAIL"| Plugin

  Plugin -->|"原始输出与<br/>回执门禁"| Solo
```

### 代理分工

| 代理 | 模式 | 职责 | 机械边界 |
|---|---|---|---|
| `solo` | primary | 闭环编排、Oracle 路由、快照回执、回滚与关闭决策 | 禁止直接编辑文件或裸 shell；仅调用 `solo_*` 工具与子代理 |
| `recon` | subagent (28 步) | LSP 优先的代码、视觉与网页侦察；产出 `EvidencePacket` 切片 | 机械只读；阻断任何写入或变异型 shell 模式 |
| `worker` | subagent (36 步) | 基于预加载切片做最小编辑、静态检查与最多 3 次局部微修复 | 单次派发 `<=3` 文件；遇 `EVIDENCE_CONFLICT` 立即停止 |
| `auditor` | subagent (24 步) | 执行 `adversarial`、`semantic_contract`、`citation_audit` 并提交 `solo_verdict` | 剥离 worker 理由；写入仅限临时 `opencode` 目录 |

### 5 层 Oracle 阶梯

| 层级 | Oracle | 关闭条件 |
|---|---|---|
| `T1_DIFF_TEST` | 单元测试 / 集成测试 / 黄金差异 | 目标测试原始输出通过且无回归 |
| `T2_STATIC_CONTRACT` | 编译 / 构建 / LSP / 类型 / Schema | 静态检查通过 **且** `auditor` 通过 `semantic_contract` 裁决 |
| `T3_RUNTIME_PROBE` | 局部运行时 / MCP / Shell 探针 | 原始探针输出覆盖正常路径与失败路径 |
| `T4_VISUAL_DIFF` | 多模态视觉对比 | 直接读取参考图与渲染产物，并由 `auditor` 裁决 |
| `T5_HUMAN_DIAGNOSTIC` | 先探针后提问 | 先执行最小只读探针，再提出有证据支撑的具体问题 |

### 插件工具与钩子

| 工具 | 用途 |
|---|---|
| `solo_peek` | 精确读取 `<=80` 行窗口（每轮最多 3 次），自动阻断 `.env` 密钥读取 |
| `solo_check` | 关闭 stdin 并带超时执行校验，内存内支持 `filter_pattern`/`tail_lines` 过滤与熔断追踪 |
| `solo_snapshot` | 与 VCS 无关的字节级 SHA-256 快照捕获、校验与原子回滚 |
| `solo_evidence` | 从磁盘精确抽取 `[start..end]` 代码切片与 SHA-256 哈希，组装 `EvidencePacket` |
| `solo_verdict` | 经 Schema 校验的盲审裁决（`PASS` \| `FAIL` \| `PARTIAL`） |
| `solo_status` | 紧凑 DAG 进度看板，记录阶段、Oracle 层级、证据、快照与裁决状态 |

运行时钩子自动强制执行核心不变量：

- **`ContextSlice` 预加载** — 自动将 `recon` 产出的精确磁盘切片注入冷启动的 `worker` 提示词，并清洗无效子代理 `sessionID`。
- **`ZERO_FILE_MUTATION` 回执与回滚** — 编辑前自动捕获 SHA-256 快照，执行后追加 `[RUNTIME_RECEIPT]` 标记幽灵编辑、`MASS_DELETION_WARNING` 与停滞熔断。
- **`HIGH_RISK_INTERLOCK` 与沙箱** — 强制执行 `recon` 只读与 `auditor` 临时目录沙箱，拦截未分离 stdio 的后台进程，并对未经授权的 VCS 提交/推送及 `.uasset`/`.umap` 删除触发确认拦截。

## 快速开始

**前置条件：** [OpenCode](https://opencode.ai) `v2.5+` 与 [Bun](https://bun.sh) `1.3+`。

1. **克隆仓库并安装依赖**
   ```bash
   git clone https://github.com/Dqz00116/opencode-solo.git && cd opencode-solo && bun install
   ```
2. **复制 4 个代理定义文件**
   ```bash
   mkdir -p ~/.config/opencode/agent && cp agent/*.md ~/.config/opencode/agent/
   ```
3. **在 `~/.config/opencode/opencode.jsonc` 中注册插件与代理**
   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "model": "google-ai-plan/gemini-4-carbon#high",
     "default_agent": "solo",
     "plugins": [{ "package": "/path/to/opencode-solo", "options": {} }],
     "agents": {
       "solo":    { "model": "google-ai-plan/gemini-4-carbon#high" },
       "recon":   { "model": "google-ai-plan/gemini-4-neon#high" },
       "worker":  { "model": "google-ai-plan/gemini-4-neon#high" },
       "auditor": { "model": "google-ai-plan/gemini-4-carbon#high" }
     }
   }
   ```

<details>
<summary>可选：本地 GPU 溢出路由与 Worker 模型升级</summary>

将首个符合条件的 `recon`/`worker` 请求路由至健康的本地模型，并发请求立即溢出至云端回退（不排队），并在连续失败后自动升级 `worker` 模型：

```jsonc
"plugins": [
  {
    "package": "/path/to/opencode-solo",
    "options": {
      "localSpillover": {
        "enabled": true,
        "healthUrl": "http://127.0.0.1:8006/health",
        "healthTimeoutMs": 150,
        "maxInflight": 1,
        "maxContextMessages": 80,
        "agents": ["recon", "worker"],
        "localModel": { "providerID": "local", "modelID": "local-model", "variant": "high" },
        "fallbackModel": { "providerID": "your-provider", "modelID": "fast-model", "variant": "high" },
        "escalationModel": { "providerID": "your-provider", "modelID": "strong-model", "variant": "high" }
      }
    }
  }
]
```

</details>

## 开发与测试

```bash
bun install
bun test
bun run typecheck
```

## 许可证

MIT
