<p align="center">
  <a href="https://github.com/Dqz00116/opencode-solo">
    <picture>
      <source srcset="./assets/logo-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="./assets/logo-light.svg" media="(prefers-color-scheme: light)">
      <img src="./assets/logo-light.svg" width="128" height="128" alt="opencode-solo">
    </picture>
  </a>
</p>
<p align="center">面向 <a href="https://opencode.ai">opencode</a> 的闭环多代理控制架构。</p>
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
> **Solo 3.0（`3.0.0-preview`）** 是一次精简统一的闭环架构重构，目前处于预览试用阶段。
> 如需历史 `v2.x` 或 `v1.x` 版本，请前往 [**Releases**](https://github.com/Dqz00116/opencode-solo/releases) 下载。

## 闭环控制架构

Solo 将软件工程建模为一套完全基于 OpenCode V2 原生工具的闭环控制系统——没有自定义工具膨胀，也没有武断的数值配额。通过将状态估计（`explore`）、有界修改（`editor`）与盲审证伪（`verify`）隔离在各自独立的上下文中，系统既能避免主上下文腐化，又能在快速内循环中即时收敛语法、导入与类型错误，并确保最终关闭仅以原始命令输出与真实磁盘变更为准，绝不轻信代理自述。

```mermaid
flowchart LR
  Task(["任务"]) --> Solo["solo<br/>闭环控制器"]
  Solo <-->|"感知：证据引用与 HANDOFF"| Explore["explore<br/>只读状态估计"]
  Solo <-->|"执行：最小修改与局部校验"| Editor["editor<br/>内循环执行器"]
  Solo <-->|"盲审：仅传差异与契约"| Verify["verify<br/>对抗式证伪"]
```

### 代理分工

| 代理 | 模式 | 职责 | 边界 |
|---|---|---|---|
| `solo` | primary | 闭环控制器，负责任务委派、校验收敛与最终关闭决策 | 源码阅读与编辑全权委派；`shell` 仅用于校验与差异检查；`read` 仅限图像与 PDF |
| `explore` | subagent | 只读状态估计器，覆盖代码（`lsp`/`grep`/`read`）、视觉、PDF 与网页文档 | 严格只读；按意图输出精简带引用回答或结构化 `HANDOFF` |
| `editor` | subagent | 有界代码执行器，负责最小内聚改动与即时局部自检 | 将交接视为可证伪假设；遇磁盘矛盾立即发出 `EVIDENCE CONFLICT` |
| `verify` | subagent | 盲审对抗证伪器（**作者 ≠ 裁判**），覆盖运行时、契约与引用核查 | 禁止修改工作区；临时探针脚本仅限写入 `/tmp/opencode` |

### 控制原则

- **快速内循环 vs. 盲审外循环** — `editor` 在紧凑内循环中就地解决语法、导入、类型与定向测试错误；`solo` 在外循环依据原始命令输出把关，并在需要独立裁决时通过信息隔离屏障派发 `verify`（仅提供目标契约、原始差异与校验命令，剥离 `editor` 的自我辩护）。
- **验证充分性** — 根据任务性质匹配关闭门槛：
  - *已有自动化测试或确定性查询*：要求原始命令输出全部通过且无回归。
  - *缺乏行为测试（纯编译、UI/视觉、跨模块契约、并发或安全路径）*：编译通过绝不等于正确，必须由 `verify` 进行盲审契约或视觉证伪。
  - *未确认的运行时故障*：先做只读探针或最小诊断埋点，绝不凭猜测直接修改业务逻辑。
  - *调研与代码审计*：逐条核对磁盘上的 `path:line` 引用与原始来源。
- **温会话 `sessionID` 续接** — 在同一假设下迭代时，`solo` 续接同一个 `editor` 的 `sessionID` 以复用其文件缓存；一旦证据证伪原假设，则先回退失败改动，再从干净状态开启新 `sessionID`。

### 可选护栏插件

四个代理完全基于 OpenCode 原生工具，不装插件即可独立运行。启用可选的零工具 `opencode-solo` 插件可额外获得四项确定性运行时钩子：

1. **符号链接安全沙箱** — 机械拦截 `explore` 的任何写操作，并将 `verify` 的写入严格限制在 `/tmp/opencode` 内（解析真实路径与悬空符号链接）。
2. **不可逆操作确认** — 对 `git commit`、`git push`、`git reset --hard`、`svn commit`/`revert` 以及 `.uasset`/`.umap` 的删除或覆写自动触发 OpenCode 原生 `ask` 确认弹窗。
3. **`sessionID` 自愈** — 按父会话追踪合法子会话 ID，静默清除未知或畸形的 `sessionID`，避免出现 `Subagent session not found` 报错。
4. **磁盘真值回执** — 在 `editor` 执行前后计算工作区文件 SHA-256 差异（同时覆盖同步返回与后台异步 `experimental.idle` 完成），并追加 `[disk receipt: ...]`。

## 快速开始

**前置条件：** [OpenCode](https://opencode.ai) `v2.5+`（若启用可选插件，还需 [Bun](https://bun.sh) `1.3+`）。

### 方式一：仅使用代理（零依赖）

```bash
git clone https://github.com/Dqz00116/opencode-solo.git && cd opencode-solo
mkdir -p ~/.config/opencode/agent && cp agent/*.md ~/.config/opencode/agent/
```

配置 `~/.config/opencode/opencode.jsonc`：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "default_agent": "solo",
  "agents": {
    "solo":    { "model": "google-ai-plan/gemini-4-carbon#high" },
    "explore": { "model": "google-ai-plan/gemini-4-neon#high" },
    "editor":  { "model": "google-ai-plan/gemini-4-neon#high" },
    "verify":  { "model": "google-ai-plan/gemini-4-carbon#high" }
  }
}
```

### 方式二：搭配可选护栏插件

在仓库目录运行 `bun install`，并在 `~/.config/opencode/opencode.jsonc` 中添加插件路径：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "default_agent": "solo",
  "plugins": ["/path/to/opencode-solo"],
  "agents": {
    "solo":    { "model": "google-ai-plan/gemini-4-carbon#high" },
    "explore": { "model": "google-ai-plan/gemini-4-neon#high" },
    "editor":  { "model": "google-ai-plan/gemini-4-neon#high" },
    "verify":  { "model": "google-ai-plan/gemini-4-carbon#high" }
  }
}
```

## 开发与测试

```bash
bun install
bun test
bun run typecheck
```

## 许可证

MIT
