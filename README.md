<p align="center">
  <a href="https://github.com/Dqz00116/opencode-solo">
    <picture>
      <source srcset="./assets/logo-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="./assets/logo-light.svg" media="(prefers-color-scheme: light)">
      <img src="./assets/logo-light.svg" width="128" height="128" alt="opencode-solo">
    </picture>
  </a>
</p>
<p align="center">A closed-loop 4-agent orchestrator + OpenCode V2 plugin for <a href="https://opencode.ai">opencode</a>.</p>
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
> **Major Refactor Preview — Solo v3.0-preview.** This branch is a ground-up agent topology + OpenCode V2 plugin refactor, currently under real-session telemetry validation. It is a preview, not a final release.
>
> **Stay on / roll back to pure-Markdown Solo v2:** `git checkout v2-legacy` (or the released tag `v2.0.0`). The `v2-legacy` branch preserves the final v2 multimodal/observer-retired state; no plugin or `bun` setup is required there.

---

### What changed in v3.0-preview

Solo v2 was a 11-file prompt pack calibrated mainly on single-bug SWE-bench tasks. After studying **7,480 real sessions** across **Windows UE/SVN game projects** and **Linux Python/TS/GPU/research workloads**, the failure modes were mechanical rather than prompt-only:

- PowerShell blacklists collided with legitimate pipelines (`Select-String`, `Get-Content -Tail`) and agents fell back to `python -c` or `cat` hacks.
- Repeated full-file reads burned context; workers re-read what recon had already seen.
- Workers claimed edits they never made (`0` byte mutations) and confidently declared success from compile-only checks.
- SVN/non-git workspaces lacked VCS-agnostic rollback; mass line deletions in config files went unnoticed.
- `svn commit` / `git push` / `.uasset` / `.umap` deletions could slip through silently.
- Invalid/hallucinated `sessionID: "ses"` broke subagent continuation instead of cold-spawning cleanly.
- Read-only agents could still run project-mutating shell commands.
- Background daemons without stdio redirection leaked FDs and hung tool calls.
- Local single-GPU requests queued and thrashed instead of spilling over to cloud.

Solo v3 fixes these with a **small orthogonal topology + mechanical plugin safeguards**:

```
solo (primary orchestrator)
 ├── recon    (read-only evidence scout; LSP-first + visual/web)
 ├── worker   (bounded actuator; <=3 files, stateful inner loop)
 └── auditor  (zero-rationale blind judge; solo_verdict)
```

### 4-agent topology

| Agent | Mode | Responsibility | Key boundary |
|---|---|---|---|
| `solo` | primary | Closed-loop controller: 5-tier oracle ladder, elastic L0-L3 routing, snapshot receipts, stop/rollback decisions | Never edits files or uses raw shell; uses `solo_*` tools + subagents |
| `recon` | subagent (12 steps) | Read-only LSP-first code/visual/web investigation; calls `solo_evidence` with exact slices + SHA-256 | Mechanically read-only; no redirects/`tee`/`sed -i`/`rm`/writes anywhere |
| `worker` | subagent (15 steps) | Reads preloaded `ContextSlice`s, minimal edit, LSP/lint + scoped tests, max 3 micro-fixes | <=3 files per dispatch; stops with `EVIDENCE_CONFLICT` instead of guessing |
| `auditor` | subagent (10 steps) | Blind audit: `adversarial`, `semantic_contract` (mandatory T2-T4 no-test), `citation_audit`; finishes `solo_verdict` | Zero worker rationale; probes only under `/tmp/opencode` or OS temp `opencode` |

All agent files use native OpenCode V2 frontmatter (`mode`, `steps`, ordered `permissions` rules). No v1 keys, no retired `explore`/`editor`/`verify`/`reviewer`/`general`/`observer`/research agents.

### 5-Tier Oracle Ladder

| Tier | Oracle | Closure requirement |
|---|---|---|
| `T1_DIFF_TEST` | Tests/diff/golden output | Raw target test output passes, no regressions |
| `T2_STATIC_CONTRACT` | Build/compile/LSP/type/schema | Static check passes **and** `auditor` `semantic_contract` verdict |
| `T3_RUNTIME_PROBE` | Scoped runtime/MCP/shell probe | Raw probe command + observed output; failure paths probed |
| `T4_VISUAL_DIFF` | Multimodal visual comparison | Reference vs rendered artifact read directly + auditor verdict |
| `T5_HUMAN_DIAGNOSTIC` | Probe-before-mutate question | Minimal non-mutating probe first, then specific evidence-backed question |

Compile-only success never closes T2-T4 without an auditor verdict. Victory is decided only by raw `solo_check` output and disk receipts, never worker prose.

### OpenCode V2 plugin (`src/`)

The package exports an `@opencode/plugin` V2 Promise-API plugin (`id: "opencode-solo"`) exposing 6 namespace-scoped tools (`solo_*`) and mechanical hooks:

- **`solo_peek`** — reads exact `<=80`-line windows; max **3 calls/turn**; call #4 is blocked with guidance to delegate to `@recon`. Secret `.env` reads blocked.
- **`solo_check`** — runs verification commands with closed stdin, timeout/kill, in-memory `filter_pattern` + `tail_lines` (replaces blocked pipelines), FD-leak guard, high-risk interlock, and failure-signature tracking.
- **`solo_snapshot`** — VCS-agnostic byte-level SHA-256 capture/verify/rollback (works on SVN or no-VCS trees); flags `ZERO_FILE_MUTATION` and `MASS_DELETION_WARNING`.
- **`solo_evidence`** — extracts exact `[start_line..end_line]` slices + SHA-256 from disk into an `EvidencePacket`.
- **`solo_verdict`** — schema-validated blind audit verdict (`adversarial` | `semantic_contract` | `citation_audit`, `PASS` | `FAIL` | `PARTIAL`).
- **`solo_status`** — compact DAG progress board (`phase`, oracle tier, evidence, snapshot, circuit breaker, verdict).

Hooks registered by `setup`:

- `ctx.tool.transform` — synchronous/replayable tool registration.
- `ctx.tool.hook("execute.before")` — read-only/auditor-temp shell guards, `sessionID` sanitization on `subagent` calls (strips hallucinated `"ses"`/non-child IDs with warning), pre-edit snapshots, `ContextSlice` injection into cold-spawned worker prompts, blind-audit envelope for auditors, high-risk interlock, daemon guard.
- `ctx.tool.hook("execute.after")` — registers child session IDs; appends `[RUNTIME_RECEIPT]` with `ZERO_FILE_MUTATION` / `MASS_DELETION_WARNING` / `[CIRCUIT_BREAKER: STALLED_GRADIENT]` to worker results.
- `ctx.permission.hook("evaluate")` — `recon` read-only deny; `auditor` temp-only write deny; high-risk VCS commit/push and `.uasset`/`.umap` deletions evaluate to `ask` unless explicitly authorized by the user prompt.
- `ctx.session.hook("context")` — tracks context depth for spillover routing.
- `ctx.session.hook("prompt")` — resets `solo_peek` quota and records explicit VCS authorization.
- `ctx.session.hook("experimental.model.resolve")` — local-first semaphore spillover router (`maxInflight: 1`, no queueing; health probe failover; worker escalation after >=2 failed attempts).
- `ctx.session.hook("experimental.idle")` — releases the local GPU slot.
- `ctx.shell.hook("create.before")` — rejects un-detached daemon/background spawns lacking stdio redirection.

### Quick Start (v3.0-preview)

Requirements: [opencode](https://opencode.ai) **v2.5+**, [bun](https://bun.sh) 1.4+ for plugin build/tests.

**1. Clone and install plugin dependencies**

```bash
git clone https://github.com/Dqz00116/opencode-solo.git
cd opencode-solo
bun install
```

**2. Install the 4 agent files**

```bash
mkdir -p ~/.config/opencode/agent
cp agent/*.md ~/.config/opencode/agent/
```

On Windows PowerShell:

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\opencode\agent" | Out-Null
Copy-Item agent\*.md "$env:USERPROFILE\.config\opencode\agent\"
```

If you are upgrading from v2, remove retired agent files so OpenCode does not register ghost agents:

```bash
rm -f ~/.config/opencode/agent/{explore,editor,verify,reviewer,general,observer,research,survey,scout,critic,writer}.md
```

**3. Configure `opencode.jsonc`**

Copy [`opencode.jsonc.example`](./opencode.jsonc.example) to `~/.config/opencode/opencode.jsonc` and replace placeholder models with your providers. The example config contains:

- `"plugins"` entry for `opencode-solo` (object form supports `options`, e.g. `localSpillover`)
- `"agents"` mapping only `solo`, `recon`, `worker`, `auditor`

To load the plugin from a local checkout instead of a package name, use the object form with the directory:

```jsonc
"plugins": [
  { "package": "./path/to/opencode-solo", "options": {} }
]
```

**4. Optional local-first GPU spillover**

Configure `localSpillover` plugin options to route the first eligible `recon`/`worker` request to a healthy local model and immediately spill concurrent requests to cloud fallback (no queueing):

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

**5. Launch opencode and select the `solo` agent.**

### Verification / Tests

```bash
bun test          # invariants + plugin hooks + 10 empirical regression scenarios
bunx tsc --noEmit # typecheck gate
```

Test coverage:
- `tests/invariants.test.ts` — exact 4-agent topology, retired agent absence, native V2 frontmatter/permissions, package exports, JSONC config.
- `tests/plugin-hooks.test.ts` — plugin id, synchronous/replayable tool transform, 6 `solo_*` tools, hook registrations, cleanup.
- `tests/regressions.test.ts` — R1–R10 empirical regressions (filtered output & peek quota, phantom edit receipt, atomic rollback & mass-deletion alert, high-risk VCS/asset interlock, ContextSlice injection, invalid `sessionID` sanitization, recon/auditor sandboxes, daemon FD guard & circuit breaker, local-first spillover router).

### File Structure

```
agent/
├── solo.md      Primary orchestrator — oracle ladder, L0-L3 routing, receipts
├── recon.md     Read-only evidence scout — LSP-first, solo_evidence slices
├── worker.md    Bounded actuator — <=3 files, stateful inner loop
└── auditor.md   Zero-rationale blind judge — solo_verdict closure
src/
├── index.ts     Plugin.define("opencode-solo") + hooks wiring
├── tools.ts     solo_peek / solo_check / solo_snapshot / solo_evidence / solo_verdict / solo_status
├── safety.ts    Read-only, auditor temp sandbox, high-risk interlock, daemon FD guard
├── snapshot.ts  VCS-agnostic SHA-256 byte snapshot + atomic rollback + mass deletion detection
├── state.ts     Peek quota, evidence packets, child session registry, circuit breaker
├── router.ts    Local-first semaphore spillover router with health probe
└── types.ts     Shared types
tests/           Invariants, plugin hook contract, R1-R10 regressions
opencode.jsonc.example
```

### Version Lines

- `main` — original v1-compatible prompt pack
- `v2` / `v2-legacy` / tag `v2.0.0` — pure-Markdown v2 line (observer retired, multimodal read)
- `v3` / this preview — plugin + 4-agent topology (`3.0.0-preview`)
