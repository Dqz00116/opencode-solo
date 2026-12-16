<p align="center">
  <a href="https://github.com/Dqz00116/opencode-solo">
    <picture>
      <source srcset="./assets/logo-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="./assets/logo-light.svg" media="(prefers-color-scheme: light)">
      <img src="./assets/logo-light.svg" width="128" height="128" alt="opencode-solo">
    </picture>
  </a>
</p>
<p align="center">Closed-loop multi-agent runtime for <a href="https://opencode.ai">opencode</a>.</p>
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
> **Solo 3.0 (`3.0.0-preview`)** is a ground-up architectural refactor currently in preview dogfooding.
> Looking for legacy prompt-only versions (`v2.x` / `v1.x`)? Download them from [**Releases**](https://github.com/Dqz00116/opencode-solo/releases).

## Highlights

- **Verified receipts over self-reports** — Closure is gated by raw command output and byte-level SHA-256 disk receipts, never agent prose.
- **4 orthogonal agents** — `solo`, `recon`, `worker`, and `auditor` enforce strict role separation and rationale-blind auditing.
- **5-Tier Oracle Ladder (`T1`–`T5`)** — Uniform verification across test-rich repos, compile-heavy monorepos, runtime probes, and multimodal UI.
- **Mechanical runtime safeguards** — VCS-agnostic byte rollback (Git/SVN/non-VCS), preloaded code slices, read-only/temp sandboxes, and commit/binary-asset interlocks.

## Architecture

```mermaid
flowchart LR
  User(["User Task"]) --> Solo["solo<br/>Primary Orchestrator"]

  Solo -->|"1. Sense"| Recon["recon<br/>Read-Only Scout"]
  Recon -->|"solo_evidence<br/>Slices + Oracle T1-T5"| Plugin[["opencode-solo<br/>Runtime Plugin"]]

  Solo -->|"2. Act (<=3 files)"| Worker["worker<br/>Stateful Inner Loop"]
  Plugin -.->|"Preload Slices +<br/>SHA-256 Snapshot"| Worker
  Worker -->|"Disk Receipt +<br/>solo_check"| Plugin

  Solo -->|"3. Blind Verify"| Auditor["auditor<br/>Zero-Rationale Judge"]
  Auditor -->|"solo_verdict<br/>PASS / FAIL"| Plugin

  Plugin -->|"Raw Output &<br/>Receipt Gate"| Solo
```

### Agents

| Agent | Mode | Role | Mechanical Boundary |
|---|---|---|---|
| `solo` | primary | Closed-loop orchestration, oracle routing, snapshots, rollback & closure | No direct file edits or raw shell; `solo_*` tools & subagents only |
| `recon` | subagent (28 steps) | LSP-first code, visual, and web investigation; emits `EvidencePacket` slices | Mechanically read-only; write/mutation shell patterns denied |
| `worker` | subagent (36 steps) | Minimal edits from preloaded slices, static checks & up to 3 scoped micro-fixes | `<=3` files per dispatch; stops on `EVIDENCE_CONFLICT` |
| `auditor` | subagent (24 steps) | Blind `adversarial`, `semantic_contract`, and `citation_audit` via `solo_verdict` | Zero worker rationale; writes restricted to temp `opencode` dirs |

### 5-Tier Oracle Ladder

| Tier | Oracle | Closure Requirement |
|---|---|---|
| `T1_DIFF_TEST` | Unit / integration / golden diff | Target tests pass with raw output and no regressions |
| `T2_STATIC_CONTRACT` | Build / compile / LSP / type / schema | Static check passes **and** `auditor` `semantic_contract` verdict |
| `T3_RUNTIME_PROBE` | Scoped runtime / MCP / shell probe | Raw probe output verified across success and failure paths |
| `T4_VISUAL_DIFF` | Multimodal visual comparison | Reference vs rendered artifact inspected directly + auditor verdict |
| `T5_HUMAN_DIAGNOSTIC` | Probe-before-mutate question | Minimal read-only probe first, followed by an evidence-backed question |

### Plugin Tools & Hooks

| Tool | Purpose |
|---|---|
| `solo_peek` | Reads exact `<=80`-line windows (`<=3` calls/turn); blocks `.env` secret reads |
| `solo_check` | Runs checks with closed stdin, timeout, in-memory `filter_pattern`/`tail_lines`, and circuit-breaker tracking |
| `solo_snapshot` | VCS-agnostic SHA-256 byte capture, verification, and atomic rollback |
| `solo_evidence` | Extracts exact `[start..end]` disk slices with SHA-256 hashes into an `EvidencePacket` |
| `solo_verdict` | Schema-validated blind audit verdict (`PASS` \| `FAIL` \| `PARTIAL`) |
| `solo_status` | Compact DAG board tracking phase, oracle tier, evidence, snapshots, and verdicts |

Automatic runtime hooks enforce the invariants transparently:

- **`ContextSlice` preloading** — Injects exact disk slices from `recon` directly into cold-spawned `worker` prompts and sanitizes invalid subagent `sessionID`s.
- **`ZERO_FILE_MUTATION` receipt & rollback** — Captures pre-edit SHA-256 snapshots and appends `[RUNTIME_RECEIPT]` flagging phantom edits, `MASS_DELETION_WARNING`, and stalled gradients.
- **`HIGH_RISK_INTERLOCK` & sandboxes** — Enforces `recon` read-only and `auditor` temp-only sandboxes, rejects un-detached daemons, and gates unapproved VCS commits/pushes and `.uasset`/`.umap` deletions.

## Quick Start

**Prerequisites:** [OpenCode](https://opencode.ai) `v2.5+` and [Bun](https://bun.sh) `1.3+`.

1. **Clone & install dependencies**
   ```bash
   git clone https://github.com/Dqz00116/opencode-solo.git && cd opencode-solo && bun install
   ```
2. **Copy the 4 agent definitions**
   ```bash
   mkdir -p ~/.config/opencode/agent && cp agent/*.md ~/.config/opencode/agent/
   ```
3. **Register the plugin and agents in `~/.config/opencode/opencode.jsonc`**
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
<summary>Optional: Local GPU Spillover & Worker Escalation</summary>

Route the first eligible `recon`/`worker` call to a healthy local model, spill concurrent calls immediately to cloud fallback without queueing, and escalate workers after repeated failures:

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

## Development

```bash
bun install
bun test
bun run typecheck
```

## License

MIT
