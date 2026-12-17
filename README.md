<p align="center">
  <a href="https://github.com/Dqz00116/opencode-solo">
    <picture>
      <source srcset="./assets/logo-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="./assets/logo-light.svg" media="(prefers-color-scheme: light)">
      <img src="./assets/logo-light.svg" width="128" height="128" alt="opencode-solo">
    </picture>
  </a>
</p>
<p align="center">Closed-loop multi-agent control architecture for <a href="https://opencode.ai">opencode</a>.</p>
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
> **Solo 3.0 (`3.0.0-preview`)** is a distilled closed-loop refactor currently in preview dogfooding.
> Looking for legacy `v2.x` or `v1.x` releases? Download them from [**Releases**](https://github.com/Dqz00116/opencode-solo/releases).

## Closed-Loop Control Architecture

Solo treats software engineering as a single closed-loop control system built purely on native OpenCode V2 tools — no custom tool sprawl and no arbitrary numeric quotas. Keeping state estimation (`explore`), bounded edits (`editor`), and blind falsification (`verify`) in isolated contexts prevents context rot, lets trivial syntax and type errors converge inside a fast inner loop, and ensures closure is decided solely by raw command outputs and real disk changes rather than agent prose.

```mermaid
flowchart LR
  Task(["Task"]) --> Solo["solo<br/>Closed-Loop Controller"]
  Solo <-->|"Sense: citations & HANDOFF"| Explore["explore<br/>Read-Only Estimator"]
  Solo <-->|"Act: minimal edits + local checks"| Editor["editor<br/>Inner-Loop Actuator"]
  Solo <-->|"Blind Verify: diff + contract only"| Verify["verify<br/>Adversarial Falsifier"]
```

### Agents

| Agent | Mode | Role | Boundary |
|---|---|---|---|
| `solo` | primary | Closed-loop controller orchestrating delegation, verification, and closure | Delegates source browsing/edits; `shell` for checks/diffs only; `read` on visuals/PDFs only |
| `explore` | subagent | Read-only state estimator for code (`lsp`/`grep`/`read`), visuals, PDFs, and web docs | Strictly read-only; adapts between direct cited answers and structured `HANDOFF` |
| `editor` | subagent | Bounded actuator owning minimal cohesive edits and immediate local sanity checks | Treats handoffs as hypotheses; halts with `EVIDENCE CONFLICT` on contradiction |
| `verify` | subagent | Blind adversarial falsifier (**Author != Judge**) across runtime, contracts, and citations | Never edits workspace; throwaway probes restricted to `/tmp/opencode` |

### Control Principles

- **Inner vs. Blind Outer Loop** — `editor` resolves local syntax, import, type, and focused test errors immediately in its tight inner loop. `solo` gates final closure in the outer loop using raw check output and, when independent judgment is needed, dispatches `verify` behind an information barrier that omits `editor`'s rationale.
- **Verification Sufficiency** — Closure matches the evidence available:
  - *Tested code / deterministic queries*: raw passing output with no regressions.
  - *Untested / compile-only / UI / cross-module / concurrency / security*: compile success is never sufficient; require blind contract or visual falsification by `verify`.
  - *Unconfirmed runtime faults*: probe or instrument first instead of mutating business logic on a guess.
  - *Research & audits*: verbatim re-verification of every `path:line` citation and source claim.
- **Warm `sessionID` Continuation** — `solo` continues the same `editor` `sessionID` while descending a single hypothesis to keep its file cache warm, and pivots to a fresh `sessionID` after reverting if evidence falsifies the hypothesis.

### Optional Guardrail Plugin

All four agents work standalone using native OpenCode tools. Installing the optional zero-tool `opencode-solo` plugin adds four deterministic runtime hooks:

1. **Symlink-safe sandbox** — Mechanically blocks `explore` mutations and restricts `verify` writes strictly to `/tmp/opencode` (resolving real paths and dangling symlinks).
2. **Irreversible action confirmation** — Triggers OpenCode's native `ask` confirmation prompt on `git commit`, `git push`, `git reset --hard`, `svn commit`/`revert`, and `.uasset`/`.umap` deletions or overwrites.
3. **`sessionID` self-healing** — Tracks valid child sessions per parent and silently strips unknown or malformed `sessionID`s so subagent calls never fail with `Subagent session not found`.
4. **Ground-truth disk receipt** — Computes pre/post SHA-256 workspace diffs for `editor` runs (both synchronous calls and async `experimental.idle` background completions) and appends `[disk receipt: ...]`.

## Quick Start

**Prerequisites:** [OpenCode](https://opencode.ai) `v2.5+` (and [Bun](https://bun.sh) `1.3+` if enabling the optional plugin).

### Option A — Agents-Only (Zero Dependencies)

```bash
git clone https://github.com/Dqz00116/opencode-solo.git && cd opencode-solo
mkdir -p ~/.config/opencode/agent && cp agent/*.md ~/.config/opencode/agent/
```

Configure `~/.config/opencode/opencode.jsonc`:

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

### Option B — With Optional Guardrail Plugin

Install dependencies in your checkout (`bun install`) and add the plugin path to `~/.config/opencode/opencode.jsonc`:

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

## Development

```bash
bun install
bun test
bun run typecheck
```

## License

MIT
