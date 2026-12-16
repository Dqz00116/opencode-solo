<p align="center">
  <a href="https://github.com/Dqz00116/opencode-solo">
    <picture>
      <source srcset="./assets/logo-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="./assets/logo-light.svg" media="(prefers-color-scheme: light)">
      <img src="./assets/logo-light.svg" width="128" height="128" alt="opencode-solo">
    </picture>
  </a>
</p>
<p align="center">A closed-loop orchestrator + specialized subagent system for <a href="https://opencode.ai">opencode</a>.</p>
<p align="center">
  <img alt="Version" src="https://img.shields.io/badge/version-2.0-8b5cf6?style=flat-square" />
  <img alt="License" src="https://img.shields.io/badge/license-MIT-blue?style=flat-square" />
  <img alt="Platform" src="https://img.shields.io/badge/platform-opencode-38bdf8?style=flat-square" />
</p>

<p align="center">
  <a href="./README.md">English</a> |
  <a href="./README.zh-CN.md">简体中文</a>
</p>

> **Solo v2.0** — for opencode v2. For the original v1-compatible release, see the `main` branch.

---

### Overview

Solo is a primary agent that orchestrates a **closed-loop workflow** — it directly senses test results via bash and delegates all code changes to specialized subagents. It iterates: edit → run tests → decide, until target tests pass.

```mermaid
graph TB
    Solo["Solo — Closed-loop Orchestrator<br/>Expert Model + bash test sensing"]
    Solo -->|"1. Initialize once"| Explore["explore<br/>Fast Model — find target tests + root cause"]
    Solo -->|"2a. Fix"| Editor["editor<br/>Fast Model — minimal diff"]
    Solo -->|"2b. Test directly"| Tests["Solo runs tests via bash<br/>reads raw output"]
    Solo -->|"3. Conditional"| Verify["verify<br/>Expert Model — adversarial"]
    Solo -.->|"on-demand"| Reviewer["reviewer<br/>Expert Model"]
    Solo -.->|"fallback"| General["general<br/>Configurable"]
```

### Why Solo?

**Closed-loop feedback.** Solo directly runs target tests via bash and reads raw output, using the failing-test count as an error signal. It iterates until tests pass — then stops immediately. This eliminates the open-loop "plan-then-execute" pattern where an agent fires off changes and hopes they work.

**Context isolation saves tokens.** Heavy file reads and tool outputs stay in subagent sessions. Solo's context holds only summaries and decisions (~5-10K tokens), not the 100K+ accumulated by traditional single-agent setups.

> [!TIP]
> This tiering gives you expert-quality planning at a fraction of the cost — the expert model processes 10K tokens instead of 100K+.

<details>
<summary>Research backing</summary>

This architecture is grounded in active research on cost-efficient LLM systems:

1. Cai, T., Wang, X., Ma, T., Chen, X., & Zhou, D. (2023). [Large Language Models as Tool Makers](https://arxiv.org/abs/2305.17126). *arXiv preprint arXiv:2305.17126*. Google DeepMind.
2. Chen, L., Zaharia, M., & Zou, J. (2023). [FrugalGPT: How to Use Large Language Models While Reducing Cost and Improving Performance](https://arxiv.org/abs/2305.05176). *arXiv preprint arXiv:2305.05176*. Stanford University.
3. Ong, I., Almahairi, A., Wu, V., Chiang, W.-L., Wu, T., Gonzalez, J. E., Kadous, M. W., & Stoica, I. (2024). [RouteLLM: Learning to Route LLMs with Preference Data](https://arxiv.org/abs/2406.18665). *arXiv preprint arXiv:2406.18665*. UC Berkeley.
4. Hong, S., Zhuge, M., Chen, J., Zheng, X., Cheng, Y., Zhang, C., et al. (2024). [MetaGPT: Meta Programming for A Multi-Agent Collaborative Framework](https://arxiv.org/abs/2308.00352). In *ICLR 2024*.
5. Qian, C., Liu, W., Liu, H., Chen, N., Dang, Y., et al. (2024). [ChatDev: Communicative Agents for Software Development](https://arxiv.org/abs/2307.07924). In *ACL 2024*.

</details>

### Benchmark

Evaluated on **SWE-bench Verified** (50 random instances, DeepSeek v4-pro / v4-flash):

**Overall:**

| Metric | Solo | Build Agent |
|--------|------|-------------|
| **Resolution** | 35/50 (70%) | 34/50 (68%) |
| **Total prompt tokens** | 63.9M | 63.2M |
| **Total output tokens** | 653K | 432K |
| **Avg duration** | 356s | 296s |
| **Stall timeouts** | 5 | 3 |
| **Cache hit rate** | 95.4% | 97.1% |

**Token distribution by agent (Solo):**

| Agent | Prompt | Output | Sessions | Model | Role |
|-------|--------|--------|----------|-------|------|
| **solo** | 29.2M | 243K | 50 | v4-pro | Orchestrator + test sensing |
| **explore** | 31.7M | 326K | 54 | v4-flash | Codebase mapping + test execution |
| **editor** | 1.5M | 48K | 66 | v4-flash | Code changes (minimal diff) |
| **verify** | 1.4M | 36K | 3 | v4-pro | Conditional adversarial (rarely triggered) |

> [!TIP]
> Solo puts **52% of tokens** (33.2M) on the cheaper v4-flash model (explore + editor), while Build uses v4-pro exclusively. Similar total tokens (63.9M vs 63.2M), but Solo's macro cost is lower — the tiered architecture delivers expert-quality orchestration at a fraction of the price.

> [!NOTE]
> SWE-bench instances are **single-bug-fix tasks** — small, self-contained, short-horizon. This is not where Solo's multi-agent architecture shines. On these tasks, Solo **matches the monolith** in both resolution and total tokens, despite the orchestration overhead.
>
> Solo's real advantage emerges in **long-horizon, multi-file tasks** where context management, specialized exploration, and iterative verification compound. The architecture is designed for complex engineering — not isolated bug fixes.
>
> These results are for reference only — actual performance depends on the task, model, and runtime environment.
### Agents

- **solo** - Closed-loop orchestrator. Runs tests via bash, delegates edits to @editor, decides on raw test output. Read-only except for bash-based test execution.
- **explore** - Read-only research. Fast model. Runs once: maps codebase, finds target tests, identifies root cause. With a multimodal model, reads screenshots, UI mockups, diagrams, charts, and PDFs directly.
- **editor** - File I/O + Shell. Fast model. Makes minimal focused changes. Does not self-test.
- **verify** - Adversarial verification. Expert model. Conditional — only for large or risky changes. Inspects screenshots and rendered output directly.
- **reviewer** - Code quality review. Expert model. On-demand.
- **general** - Fallback. Research + execution in one agent.

### Quick Start

**1. Install agent files**

```bash
git clone https://github.com/Dqz00116/opencode-solo.git
cp opencode-solo/agent/*.md ~/.config/opencode/agent/
```

> [!TIP]
> Windows PowerShell: `Copy-Item opencode-solo\agent\*.md $env:USERPROFILE\.config\opencode\agent\`

> [!IMPORTANT]
> **Upgrading?** `observer` is retired — multimodal models now read visual files directly via the `read` tool. Remove stale files and config so opencode does not register a config-only ghost agent:
>
> ```bash
> rm -f ~/.config/opencode/agent/observer.md ~/.config/opencode/agents/observer.md
> ```
>
> Windows PowerShell: `Remove-Item "$env:USERPROFILE\.config\opencode\agent\observer.md","$env:USERPROFILE\.config\opencode\agents\observer.md" -ErrorAction SilentlyContinue`
>
> Also remove `"observer"` from `agents` in your `opencode.jsonc`.

**2. Configure models**

Agent files are **model-agnostic**. Map each agent to a provider in your `opencode.jsonc`:

```bash
cp opencode-solo/opencode.jsonc.example ~/.config/opencode/opencode.jsonc
```

Edit the file — replace placeholders with your own models. See [opencode.jsonc.example](./opencode.jsonc.example).

> [!NOTE]
> Background subagents are native in opencode v2 — task tool `background` parameter / command frontmatter `subagent: true`. No environment variable needed.

> [!NOTE]
> `read` passes PNG/JPEG/GIF/WebP/PDF directly to multimodal models. With a multimodal model assigned, `explore`, `editor`, `verify`, `reviewer`, `survey`, and `critic` inspect screenshots, UI mockups, diagrams, charts, and PDFs directly — no separate vision shim. Just make sure the model you assign supports image/PDF input.

**3. Launch opencode and select the `solo` agent.**

### Workflow

```mermaid
flowchart TD
    Req["User request"] --> Init["explore — find target tests + root cause"]
    Init -->|"findings"| Loop
    subgraph Loop ["Closed-loop — max 5 rounds"]
        Edit["editor — fix failing tests"] --> Test["Solo runs target tests via bash"]
        Test --> Check{"All pass + no regression?"}
        Check -->|"No"| Edit
    end
    Check -->|"Yes"| Size{"Large or risky change?"}
    Size -->|"No"| Done["Report to user"]
    Size -->|"Yes"| Verify["verify — adversarial testing"]
    Verify -->|"PASS"| Done
```

### File Structure

```
agent/
├── solo.md         Orchestrator — closed-loop, bash test sensing + editor delegation
├── explore.md      Initializer — find target tests + root cause (runs once)
├── editor.md       Actuator — minimal diff, no self-test
├── verify.md       Conditional adversarial verification — only for large/risky changes
├── general.md      Fallback — research + execution in one agent
├── reviewer.md     Code review — quality, architecture, conventions
├── research.md     Research orchestrator — contract, gather, synthesize, critique
├── survey.md       Internal code surveyor — [code:file:L] pointers
├── scout.md        External web recon — [web:url] pointers
├── critic.md       Adversarial verifier — re-runs queries, pastes raw output
└── writer.md       Report composer — writes docs/research/**
```

All `.md` files contain only behavior (prompt, permissions, mode). Models are configured separately in `opencode.jsonc`.

### Requirements

- [opencode](https://opencode.ai)
- At least one LLM provider configured
- Targets opencode v2 (v1.18+ also works — permission action names are auto-compatible)

## Research variant (`code-research` branch)

This branch adds a **research** primary agent for investigative work (initially code analysis), reusing Solo's expert-orchestrates + fast-executes pattern. The orchestrator builds a research contract, dispatches specialized subagents to gather evidence, and decides on the **critic's raw static-query output** rather than test results. This branch is local-only (not pushed to remote).

| Agent | Model tier | Role |
|---|---|---|
| research (primary) | strong / max | orchestrator: builds research contract, dispatches, decides on critic's raw output |
| survey | fast / medium | internal code surveyor — code, docs, diagrams, PDFs; `[code:file:L]` pointers |
| scout | fast / medium | external web recon, `[web:url]` pointers |
| critic | strong / high | adversarial verifier, re-runs queries + pastes raw output, last word |
| writer | fast / medium | report composer, writes `docs/research/**` |
| general (reused) | — | fallback |

**How it differs from solo:**

- Solo's signal = test output; Research's signal = critic's report containing pasted raw static-query output.
- Solo fixes bugs; Research produces verified analysis reports.
- Both share the closed-loop, permission-gated, expert-orchestrates-fast-executes design.
- Solo's own agents (solo/editor/verify/reviewer/explore) are kept unchanged on this branch — both modes remain usable.
- Honest limitation: existence/structural claims reach Solo-level objective closure via raw query output; interpretive claims (patterns, intent) rely on expert judgment + confidence labeling and are explicitly separated in the report.

## Version lines

- `main` — the original v1-compatible line
- `v2` — the opencode v2 native line (this branch)

Both lines are actively maintained and will continue to receive updates and iterations.
