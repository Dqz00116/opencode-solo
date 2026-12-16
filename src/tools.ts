import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import type { ToolContext, ToolEditor } from "@opencode/plugin/promise/tool";
import {
  checkAuditorShellCommand,
  checkHighRiskMutation,
  detectDaemonFdLeakRisk,
  isCanonicalWithinDir,
  isReadOnlyShellCommand,
  resolveRealOrAncestorPath,
  resolveSoloTempDir,
} from "./safety";
import { SnapshotManager, formatRuntimeReceipt, sha256Hex, splitFileLines } from "./snapshot";
import type { SoloStateStore } from "./state";
import type {
  ContextSlice,
  EvidencePacket,
  OracleTier,
  VerdictFinding,
  VerdictReport,
  WorkloadRegime,
} from "./types";
import { ORACLE_TIERS, WORKLOAD_REGIMES } from "./types";

export interface SoloToolServices {
  state: SoloStateStore;
  snapshots: SnapshotManager;
  projectDir: string;
  tempDir: string;
}

export interface FilteredOutput {
  lines: string[];
  matchedLines: number;
  totalLines: number;
  returnedLines: number;
  filterError?: string;
}

export interface ShellRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  error?: string;
}

function asRecord(input: unknown): Record<string, any> {
  return input !== null && typeof input === "object" ? (input as Record<string, any>) : {};
}

function sanitizeJsonValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) return null;
  const t = typeof value;
  if (t === "string" || t === "boolean") return value;
  if (t === "number") return Number.isFinite(value) ? value : null;
  if (t === "bigint") return value.toString();
  if (t === "function" || t === "symbol") return null;
  if (t === "object") {
    const obj = value as object;
    if (seen.has(obj)) return null;
    seen.add(obj);
    if (Array.isArray(obj)) {
      const out = obj.map((item) => sanitizeJsonValue(item, seen));
      seen.delete(obj);
      return out;
    }
    if (obj instanceof Date) {
      seen.delete(obj);
      return Number.isFinite(obj.getTime()) ? obj.toISOString() : null;
    }
    if (Buffer.isBuffer(obj)) {
      seen.delete(obj);
      return obj.toString("base64");
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
      out[k] = sanitizeJsonValue(v, seen);
    }
    seen.delete(obj);
    return out;
  }
  return null;
}

export function sanitizeJsonMetadata(record: Record<string, unknown>): Record<string, any> {
  if (!record || typeof record !== "object" || Array.isArray(record)) return {};
  return sanitizeJsonValue(record) as Record<string, any>;
}

function agentName(agent: unknown): string {
  const value = String(agent ?? "").trim().toLowerCase();
  const idx = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  return idx >= 0 ? value.slice(idx + 1) : value;
}

function resolveProjectPath(projectDir: string, p: string): string {
  const expanded = p.startsWith("~/") ? path.join(process.env.HOME ?? "", p.slice(2)) : p;
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(projectDir, expanded);
}

function isSecretEnvPath(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (base === ".env.example") return false;
  return base === ".env" || base.startsWith(".env.");
}

function formatNumberedLines(lines: string[], startLine: number): string {
  return lines.map((line, idx) => `${startLine + idx}: ${line}`).join("\n");
}

export function filterOutput(
  stdout: string,
  stderr: string,
  filterPattern?: string,
  tailLines = 120,
): FilteredOutput {
  const rawLines = [...splitFileLines(stdout), ...splitFileLines(stderr)];
  const totalLines = rawLines.length;
  let lines = rawLines;
  let filterError: string | undefined;
  if (filterPattern && filterPattern.trim().length > 0) {
    try {
      const re = new RegExp(filterPattern, "i");
      lines = rawLines.filter((line) => re.test(line));
    } catch (err) {
      filterError = err instanceof Error ? err.message : String(err);
    }
  }
  const matchedLines = lines.length;
  const tailCount = Math.max(1, Math.min(1000, Math.floor(tailLines)));
  const tailed = lines.slice(-tailCount);
  return {
    lines: tailed,
    matchedLines,
    totalLines,
    returnedLines: tailed.length,
    filterError,
  };
}

function runShellCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ShellRunResult> {
  return new Promise<ShellRunResult>((resolve) => {
    const start = Date.now();
    const isPosix = process.platform !== "win32";
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, {
        cwd,
        shell: true,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: isPosix,
      });
    } catch (err) {
      resolve({
        exitCode: 1,
        stdout: "",
        stderr: "",
        timedOut: false,
        durationMs: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const MAX_CAPTURE = 4_000_000;
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let finished = false;
    let killFallback: ReturnType<typeof setTimeout> | undefined;

    const append = (current: string, chunk: string): string => {
      const next = current + chunk;
      return next.length > MAX_CAPTURE ? next.slice(next.length - MAX_CAPTURE) : next;
    };
    const finish = (exitCode: number | null, error?: string) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (killFallback) clearTimeout(killFallback);
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve({
        exitCode: timedOut && (exitCode === null || exitCode === 0) ? 124 : exitCode,
        stdout,
        stderr,
        timedOut,
        durationMs: Date.now() - start,
        error,
      });
    };

    const killProcessTree = () => {
      const pid = child.pid;
      if (pid) {
        if (isPosix) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // process group may already be gone
          }
        } else {
          try {
            const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
              stdio: "ignore",
              windowsHide: true,
            });
            killer.unref?.();
          } catch {
            // ignore
          }
        }
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      try {
        child.stdout?.destroy();
      } catch {
        // ignore
      }
      try {
        child.stderr?.destroy();
      } catch {
        // ignore
      }
      if (!killFallback) {
        killFallback = setTimeout(() => {
          finish(timedOut ? 124 : child.exitCode ?? 137);
        }, 80);
        killFallback.unref?.();
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killProcessTree();
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      killProcessTree();
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout = append(stdout, chunk.toString());
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr = append(stderr, chunk.toString());
    });
    child.on("error", (err) => {
      finish(child.exitCode, err.message);
    });
    child.on("exit", (code) => {
      if (timedOut || aborted) {
        finish(timedOut ? 124 : code);
      }
    });
    child.on("close", (code) => {
      finish(code);
    });
  });
}

let evidenceCounter = 0;

export function registerSoloTools(editor: ToolEditor, services: SoloToolServices): void {
  const { state, snapshots, projectDir, tempDir } = services;

  editor.namespace({
    name: "solo",
    description: "Solo v3 closed-loop orchestration tools",
  });

  const namespaceOptions = { namespace: "solo", codemode: true } as const;

  // -------------------------------------------------------------------------
  // solo_peek
  // -------------------------------------------------------------------------
  editor.add({
    name: "peek",
    description:
      "Read an exact line window (<=80 lines) from a workspace file. Quota: at most 3 calls per user turn; the 4th call is blocked and instructs delegation to @recon. Replaces shell cat/head/tail/Select-String/Get-Content -Tail workarounds.",
    input: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative or absolute file path." },
        start_line: { type: "integer", minimum: 1, description: "1-based first line (default 1)." },
        max_lines: { type: "integer", minimum: 1, description: "Maximum lines to return (capped at 80)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    options: namespaceOptions,
    execute: async (rawInput: unknown, context: ToolContext) => {
      const input = asRecord(rawInput);
      const filePath = typeof input.path === "string" ? input.path : "";
      const sessionID = String(context.sessionID ?? "");
      if (!filePath) {
        return {
          content: "PEEK_ERROR: path is required",
          metadata: sanitizeJsonMetadata({ blocked: true, reason: "INVALID_INPUT" }),
        };
      }
      const absPath = resolveProjectPath(projectDir, filePath);
      const realPath = resolveRealOrAncestorPath(absPath);
      if (isSecretEnvPath(filePath) || isSecretEnvPath(absPath) || isSecretEnvPath(realPath)) {
        return {
          content: `BLOCKED [SECRET_FILE]: solo_peek refuses to expose secret env files (${filePath}).`,
          metadata: sanitizeJsonMetadata({ blocked: true, reason: "SECRET_FILE", path: filePath }),
        };
      }
      if (!isCanonicalWithinDir(absPath, projectDir) && !isCanonicalWithinDir(absPath, tempDir)) {
        return {
          content: `BLOCKED [WORKSPACE_BOUNDARY]: solo_peek cannot read outside workspace or temp sandbox (${filePath}).`,
          metadata: sanitizeJsonMetadata({ blocked: true, reason: "WORKSPACE_BOUNDARY", path: filePath }),
        };
      }
      const peekState = state.getPeekState(sessionID);
      if (peekState.remaining <= 0) {
        return {
          content:
            "PEEK_QUOTA_EXCEEDED: 3/3 solo_peek calls used this turn. Delegate broader reading to @recon (subagent agent \"recon\") with exact questions, or use surgical solo_evidence slices. Do not work around the quota with python -c / cat / sed / head / tail shell commands.",
          metadata: sanitizeJsonMetadata({
            blocked: true,
            reason: "PEEK_QUOTA_EXCEEDED",
            peekCount: peekState.peekCount,
            remainingPeeks: 0,
            maxPeeksPerTurn: peekState.maxPeeksPerTurn,
          }),
        };
      }
      let text: string;
      try {
        const stat = fs.statSync(absPath);
        if (!stat.isFile()) {
          return {
            content: `PEEK_ERROR: ${filePath} is not a regular file`,
            metadata: sanitizeJsonMetadata({
              blocked: false,
              reason: "READ_ERROR",
              path: filePath,
              peekCount: peekState.peekCount,
              remainingPeeks: peekState.remaining,
            }),
          };
        }
        text = fs.readFileSync(absPath, "utf8");
      } catch (err) {
        return {
          content: `PEEK_ERROR: cannot read ${filePath}: ${err instanceof Error ? err.message : String(err)}`,
          metadata: sanitizeJsonMetadata({
            blocked: false,
            reason: "READ_ERROR",
            path: filePath,
            peekCount: peekState.peekCount,
            remainingPeeks: peekState.remaining,
          }),
        };
      }
      const quota = state.consumePeek(sessionID);
      const lines = splitFileLines(text);
      const startLine = Math.max(1, Math.floor(Number(input.start_line ?? 1)) || 1);
      const requestedMax = Math.floor(Number(input.max_lines ?? state.maxPeekLines)) || state.maxPeekLines;
      const maxLines = Math.max(1, Math.min(state.maxPeekLines, requestedMax));
      const endLine = Math.min(lines.length, startLine + maxLines - 1);
      const windowLines = startLine <= lines.length ? lines.slice(startLine - 1, endLine) : [];
      const content =
        startLine > lines.length
          ? `PEEK ${filePath}: empty range (start_line ${startLine} > total_lines ${lines.length}) (call ${quota.peekCount}/${quota.maxPeeksPerTurn})`
          : `PEEK ${filePath}:${startLine}-${endLine} of ${lines.length} lines (call ${quota.peekCount}/${quota.maxPeeksPerTurn})\n` +
            formatNumberedLines(windowLines, startLine);
      return {
        content,
        metadata: sanitizeJsonMetadata({
          blocked: false,
          path: filePath,
          startLine,
          endLine: windowLines.length > 0 ? endLine : 0,
          totalLines: lines.length,
          linesReturned: windowLines.length,
          peekCount: quota.peekCount,
          remainingPeeks: quota.remaining,
          maxPeeksPerTurn: quota.maxPeeksPerTurn,
          clamped: requestedMax > state.maxPeekLines,
        }),
      };
    },
  });

  // -------------------------------------------------------------------------
  // solo_check
  // -------------------------------------------------------------------------
  editor.add({
    name: "check",
    description:
      "Run a verification/build/test command with safe stdio handling, timeout, and in-memory stdout/stderr filtering via filter_pattern + tail_lines. Replaces blocked `| Select-String` / `Get-Content -Tail` pipelines and prevents FD-leak daemon hangs.",
    input: {
      type: "object",
      properties: {
        command: { type: "string", description: "Command to execute." },
        cwd: { type: "string", description: "Optional working directory relative to project root." },
        filter_pattern: {
          type: "string",
          description: "Case-insensitive RegExp applied to stdout/stderr lines in memory before tailing.",
        },
        tail_lines: {
          type: "integer",
          minimum: 1,
          description: "Keep only the last N output lines after filtering (default 120).",
        },
        timeout_ms: {
          type: "integer",
          minimum: 100,
          description: "Kill command after this many milliseconds (default 120000).",
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
    options: namespaceOptions,
    execute: async (rawInput: unknown, context: ToolContext) => {
      const input = asRecord(rawInput);
      const command = typeof input.command === "string" ? input.command : "";
      const sessionID = String(context.sessionID ?? "");
      const agent = agentName(context.agent);
      if (!command.trim()) {
        return {
          content: "CHECK_ERROR: command is required",
          metadata: sanitizeJsonMetadata({ blocked: true, reason: "INVALID_INPUT" }),
        };
      }
      const cwd = input.cwd
        ? resolveProjectPath(projectDir, String(input.cwd))
        : projectDir;

      const risk = checkHighRiskMutation(command);
      if (risk.highRisk && !state.isHighRiskAuthorized(sessionID, risk)) {
        return {
          content: `BLOCKED [HIGH_RISK_INTERLOCK]: ${risk.category}: ${risk.reason}. Ask for explicit user authorization first.`,
          metadata: sanitizeJsonMetadata({
            blocked: true,
            reason: "HIGH_RISK_INTERLOCK",
            category: risk.category,
            command,
          }),
        };
      }
      const daemonRisk = detectDaemonFdLeakRisk(command);
      if (daemonRisk.risky) {
        return {
          content: `BLOCKED [FD_LEAK_GUARD]: ${daemonRisk.reason} ${daemonRisk.suggestion ?? ""}`.trim(),
          metadata: sanitizeJsonMetadata({
            blocked: true,
            reason: "FD_LEAK_GUARD",
            command,
          }),
        };
      }
      if (agent === "recon") {
        const decision = isReadOnlyShellCommand(command);
        if (!decision.allowed) {
          return {
            content: `BLOCKED [READ_ONLY_SANDBOX]: recon is read-only: ${decision.reason}`,
            metadata: sanitizeJsonMetadata({ blocked: true, reason: "READ_ONLY_SANDBOX", command }),
          };
        }
      } else if (agent === "auditor") {
        const decision = checkAuditorShellCommand(command, projectDir, tempDir, cwd);
        if (!decision.allowed) {
          return {
            content: `BLOCKED [AUDITOR_TEMP_SANDBOX]: ${decision.reason}`,
            metadata: sanitizeJsonMetadata({ blocked: true, reason: "AUDITOR_TEMP_SANDBOX", command }),
          };
        }
      }

      const timeoutMs = Math.max(
        100,
        Math.min(600_000, Math.floor(Number(input.timeout_ms ?? 120_000)) || 120_000),
      );
      const tailLines = Math.max(
        1,
        Math.min(1000, Math.floor(Number(input.tail_lines ?? 120)) || 120),
      );
      const filterPattern = typeof input.filter_pattern === "string" ? input.filter_pattern : undefined;
      const run = await runShellCommand(command, cwd, timeoutMs, context.signal);
      const filtered = filterOutput(run.stdout, run.stderr, filterPattern, tailLines);
      const effectiveExit = run.timedOut ? 124 : run.exitCode ?? 1;
      const combinedForSignature = `${run.stdout}\n${run.stderr}`;

      let stalledGradient = false;
      let shouldEscalateWorker = false;
      let failureSignature: string | undefined;
      if (effectiveExit !== 0 || run.error) {
        const failState = state.noteCheckFailure(
          sessionID,
          command,
          combinedForSignature,
          effectiveExit,
        );
        stalledGradient = failState.stalledGradient;
        shouldEscalateWorker = failState.shouldEscalateWorker;
        failureSignature = failState.signature;
      } else {
        state.noteCheckSuccess(sessionID);
      }

      const contentLines: string[] = [];
      contentLines.push(`exit_code: ${effectiveExit}`);
      contentLines.push(`duration_ms: ${run.durationMs}`);
      contentLines.push(`total_lines: ${filtered.totalLines}`);
      contentLines.push(`matched_lines: ${filtered.matchedLines}`);
      contentLines.push(`returned_lines: ${filtered.returnedLines}`);
      if (run.timedOut) contentLines.push("timed_out: true");
      if (run.error) contentLines.push(`spawn_error: ${run.error}`);
      if (filtered.filterError) contentLines.push(`filter_error: ${filtered.filterError}`);
      contentLines.push("---");
      contentLines.push(...filtered.lines);
      if (stalledGradient) {
        contentLines.push(
          "[CIRCUIT_BREAKER: STALLED_GRADIENT] Repeating identical failure signature detected; stop the micro-loop, escalate worker to the strong model, and re-evaluate the root hypothesis.",
        );
      }
      return {
        content: contentLines.join("\n"),
        metadata: sanitizeJsonMetadata({
          blocked: false,
          exitCode: effectiveExit,
          durationMs: run.durationMs,
          timedOut: run.timedOut,
          totalLines: filtered.totalLines,
          matchedLines: filtered.matchedLines,
          returnedLines: filtered.returnedLines,
          lines: filtered.lines,
          stalledGradient,
          shouldEscalateWorker,
          workerFailureCount: state.getCircuitState(sessionID).workerFailureCount,
          failureSignature,
        }),
      };
    },
  });

  // -------------------------------------------------------------------------
  // solo_snapshot
  // -------------------------------------------------------------------------
  editor.add({
    name: "snapshot",
    description:
      "VCS-agnostic byte-level SHA-256 snapshot: capture pre-edit file bytes, verify zero-mutation/mass-deletion receipts, or atomically roll back multi-file byte contents without requiring .git.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["capture", "verify", "rollback"] },
        turn_id: { type: "string", description: "Snapshot identifier; defaults to latest for verify/rollback." },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Target file paths for capture.",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    options: namespaceOptions,
    execute: async (rawInput: unknown, context: ToolContext) => {
      const input = asRecord(rawInput);
      const action = String(input.action ?? "");
      const turnIdInput = typeof input.turn_id === "string" && input.turn_id.trim() ? input.turn_id.trim() : undefined;
      const sessionID = String(context.sessionID ?? "");
      if (action === "capture") {
        let paths: string[] = Array.isArray(input.paths)
          ? input.paths.filter((p: unknown): p is string => typeof p === "string" && p.trim().length > 0)
          : [];
        if (paths.length === 0) {
          const evidence = state.getLatestEvidence();
          if (evidence) paths = evidence.slices.map((s) => s.path);
        }
        if (paths.length === 0) {
          return {
            content: "SNAPSHOT_ERROR: capture requires paths[] (or an existing evidence packet)",
            metadata: sanitizeJsonMetadata({ action, blocked: true, reason: "NO_PATHS" }),
          };
        }
        const turnId = turnIdInput ?? snapshots.nextTurnId("snap");
        const snapshot = snapshots.capture(turnId, projectDir, paths, sessionID);
        const lines = [`SNAPSHOT_CAPTURED turn_id=${turnId} files=${snapshot.files.length}`];
        for (const f of snapshot.files) {
          lines.push(
            `- ${f.relPath}: existed=${f.existed} sha256=${f.sha256 ?? "none"} lines=${f.lineCount} bytes=${f.sizeBytes}`,
          );
        }
        return {
          content: lines.join("\n"),
          metadata: sanitizeJsonMetadata({
            action,
            turnId,
            files: snapshot.files.map((f) => ({
              path: f.relPath,
              absPath: f.absPath,
              existed: f.existed,
              sha256: f.sha256,
              lineCount: f.lineCount,
              sizeBytes: f.sizeBytes,
            })),
          }),
        };
      }
      if (action === "verify") {
        const verification = snapshots.verify(turnIdInput);
        if (!verification.turnFound) {
          return {
            content: `SNAPSHOT_NOT_FOUND turn_id=${turnIdInput ?? ""}`,
            metadata: sanitizeJsonMetadata({ action, turnFound: false, turnId: turnIdInput ?? null }),
          };
        }
        const { receipt: _receipt, ...rest } = verification;
        return {
          content: verification.receipt,
          metadata: sanitizeJsonMetadata({ action, ...rest }),
        };
      }
      if (action === "rollback") {
        const rollback = snapshots.rollback(turnIdInput);
        if (!rollback.turnFound) {
          return {
            content: `SNAPSHOT_NOT_FOUND turn_id=${turnIdInput ?? ""}`,
            metadata: sanitizeJsonMetadata({ action, ...rollback }),
          };
        }
        return {
          content: `SNAPSHOT_ROLLED_BACK turn_id=${rollback.turnId} restored=${rollback.restored.length} removed=${rollback.removed.length} duration_ms=${rollback.durationMs}`,
          metadata: sanitizeJsonMetadata({ action, ...rollback }),
        };
      }
      throw new Error("solo_snapshot: action must be capture, verify, or rollback");
    },
  });

  // -------------------------------------------------------------------------
  // solo_evidence
  // -------------------------------------------------------------------------
  editor.add({
    name: "evidence",
    description:
      "Extract exact [start_line..end_line] file slices + SHA-256 from disk into an EvidencePacket for ContextSlice injection into cold-spawned worker prompts.",
    input: {
      type: "object",
      properties: {
        oracle_tier: { type: "string", enum: [...ORACLE_TIERS] },
        regime: { type: "string", enum: [...WORKLOAD_REGIMES] },
        summary: { type: "string" },
        hypotheses: { type: "array", items: { type: "string" } },
        slices: {
          type: "array",
          items: {
            type: "object",
            properties: {
              path: { type: "string" },
              start_line: { type: "integer", minimum: 1 },
              end_line: { type: "integer", minimum: 1 },
              note: { type: "string" },
            },
            required: ["path", "start_line", "end_line"],
            additionalProperties: false,
          },
        },
        candidate_checks: { type: "array", items: { type: "string" } },
      },
      required: ["slices"],
      additionalProperties: false,
    },
    options: namespaceOptions,
    execute: async (rawInput: unknown, context: ToolContext) => {
      const input = asRecord(rawInput);
      const sessionID = String(context.sessionID ?? "");
      const oracleTierRaw = input.oracle_tier === undefined ? "T1_DIFF_TEST" : String(input.oracle_tier);
      if (!ORACLE_TIERS.includes(oracleTierRaw as OracleTier)) {
        throw new Error(`solo_evidence: invalid oracle_tier ${oracleTierRaw}`);
      }
      const regimeRaw = input.regime === undefined ? "TEST_RICH" : String(input.regime);
      if (!WORKLOAD_REGIMES.includes(regimeRaw as WorkloadRegime)) {
        throw new Error(`solo_evidence: invalid regime ${regimeRaw}`);
      }
      const rawSlices = Array.isArray(input.slices) ? input.slices : [];
      if (rawSlices.length === 0) {
        throw new Error("solo_evidence: slices[] must contain at least one slice");
      }
      const slices: ContextSlice[] = [];
      for (const rawSlice of rawSlices) {
        const s = asRecord(rawSlice);
        const requestedPath = typeof s.path === "string" ? s.path.trim() : "";
        if (!requestedPath) throw new Error("solo_evidence: slice.path is required");
        const absPath = resolveProjectPath(projectDir, requestedPath);
        const realPath = resolveRealOrAncestorPath(absPath);
        if (isSecretEnvPath(requestedPath) || isSecretEnvPath(absPath) || isSecretEnvPath(realPath)) {
          throw new Error(`BLOCKED [SECRET_FILE]: solo_evidence refuses secret env files (${requestedPath})`);
        }
        if (!isCanonicalWithinDir(absPath, projectDir) && !isCanonicalWithinDir(absPath, tempDir)) {
          throw new Error(
            `BLOCKED [WORKSPACE_BOUNDARY]: solo_evidence path escapes workspace (${requestedPath})`,
          );
        }
        let buffer: Buffer;
        try {
          buffer = fs.readFileSync(absPath);
        } catch (err) {
          throw new Error(
            `solo_evidence: cannot read ${requestedPath}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        const text = buffer.toString("utf8");
        const lines = splitFileLines(text);
        const startLine = Math.floor(Number(s.start_line));
        const endRequested = Math.floor(Number(s.end_line));
        if (!Number.isFinite(startLine) || startLine < 1) {
          throw new Error(`solo_evidence: invalid start_line for ${requestedPath}`);
        }
        if (!Number.isFinite(endRequested) || endRequested < startLine) {
          throw new Error(`solo_evidence: invalid end_line for ${requestedPath}`);
        }
        if (startLine > lines.length) {
          throw new Error(
            `solo_evidence: start_line ${startLine} exceeds ${requestedPath} (${lines.length} lines)`,
          );
        }
        const endLine = Math.min(endRequested, lines.length);
        const sliceLines = lines.slice(startLine - 1, endLine);
        const sliceText = sliceLines.join("\n");
        slices.push({
          path: requestedPath.replace(/\\/g, "/"),
          start_line: startLine,
          end_line: endLine,
          text: sliceText,
          numbered: formatNumberedLines(sliceLines, startLine),
          sha256: sha256Hex(sliceText),
          fileSha256: sha256Hex(buffer),
          totalLines: lines.length,
          ...(typeof s.note === "string" ? { note: s.note } : {}),
        });
      }
      const packetId = `ev_${Date.now().toString(36)}_${++evidenceCounter}`;
      const packet: EvidencePacket = {
        id: packetId,
        sessionID,
        createdAt: Date.now(),
        oracleTier: oracleTierRaw as OracleTier,
        regime: regimeRaw as WorkloadRegime,
        summary: typeof input.summary === "string" ? input.summary : "",
        hypotheses: Array.isArray(input.hypotheses)
          ? input.hypotheses.filter((h: unknown): h is string => typeof h === "string")
          : [],
        slices,
        candidateChecks: Array.isArray(input.candidate_checks)
          ? input.candidate_checks.filter((c: unknown): c is string => typeof c === "string")
          : [],
      };
      state.saveEvidence(packet);
      const totalLines = slices.reduce((sum, s) => sum + (s.end_line - s.start_line + 1), 0);
      const lines = [
        `EVIDENCE_PACKET ${packetId}`,
        `oracle_tier: ${packet.oracleTier}`,
        `regime: ${packet.regime}`,
        `slices: ${slices.length} total_lines: ${totalLines}`,
      ];
      for (const s of slices) {
        lines.push(
          `- ${s.path}:${s.start_line}-${s.end_line} sha256=${s.sha256} file_sha256=${s.fileSha256}${s.note ? ` note=${s.note}` : ""}`,
        );
      }
      return {
        content: lines.join("\n"),
        metadata: sanitizeJsonMetadata({
          packetId,
          oracleTier: packet.oracleTier,
          regime: packet.regime,
          summary: packet.summary,
          hypotheses: packet.hypotheses,
          candidateChecks: packet.candidateChecks,
          sliceCount: slices.length,
          totalLines,
          slices: slices.map((s) => ({
            path: s.path,
            start_line: s.start_line,
            end_line: s.end_line,
            sha256: s.sha256,
            fileSha256: s.fileSha256,
            text: s.text,
            numbered: s.numbered,
            totalLines: s.totalLines,
            note: s.note,
          })),
        }),
      };
    },
  });

  // -------------------------------------------------------------------------
  // solo_verdict
  // -------------------------------------------------------------------------
  editor.add({
    name: "verdict",
    description:
      "Record a schema-validated blind audit verdict (adversarial | semantic_contract | citation_audit) with PASS | FAIL | PARTIAL and severity-ranked findings.",
    input: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["adversarial", "semantic_contract", "citation_audit"] },
        status: { type: "string", enum: ["PASS", "FAIL", "PARTIAL"] },
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              severity: { type: "string", enum: ["critical", "major", "minor"] },
              location: { type: "string" },
              detail: { type: "string" },
            },
            required: ["severity", "detail"],
            additionalProperties: false,
          },
        },
        commands_executed: { type: "array", items: { type: "string" } },
      },
      required: ["mode", "status", "findings"],
      additionalProperties: false,
    },
    options: namespaceOptions,
    execute: async (rawInput: unknown, context: ToolContext) => {
      const input = asRecord(rawInput);
      const sessionID = String(context.sessionID ?? "");
      const mode = String(input.mode ?? "");
      if (!["adversarial", "semantic_contract", "citation_audit"].includes(mode)) {
        throw new Error(`solo_verdict: invalid mode ${mode}`);
      }
      const status = String(input.status ?? "");
      if (!["PASS", "FAIL", "PARTIAL"].includes(status)) {
        throw new Error(`solo_verdict: invalid status ${status}`);
      }
      if (!Array.isArray(input.findings)) {
        throw new Error("solo_verdict: findings[] is required");
      }
      const findings: VerdictFinding[] = input.findings.map((rawFinding: unknown, idx: number) => {
        const f = asRecord(rawFinding);
        const severity = String(f.severity ?? "");
        if (!["critical", "major", "minor"].includes(severity)) {
          throw new Error(`solo_verdict: findings[${idx}].severity invalid`);
        }
        const detail = typeof f.detail === "string" ? f.detail : "";
        if (!detail.trim()) throw new Error(`solo_verdict: findings[${idx}].detail is required`);
        return {
          severity: severity as VerdictFinding["severity"],
          ...(typeof f.location === "string" ? { location: f.location } : {}),
          detail,
        };
      });
      const commandsExecuted = Array.isArray(input.commands_executed)
        ? input.commands_executed.filter((c: unknown): c is string => typeof c === "string")
        : [];
      const report: VerdictReport = {
        sessionID,
        mode: mode as VerdictReport["mode"],
        status: status as VerdictReport["status"],
        findings,
        commandsExecuted,
        recordedAt: Date.now(),
      };
      state.recordVerdict(report);
      const criticalCount = findings.filter((f) => f.severity === "critical").length;
      const majorCount = findings.filter((f) => f.severity === "major").length;
      const minorCount = findings.filter((f) => f.severity === "minor").length;
      const lines = [
        `VERDICT ${status} mode=${mode} findings=${findings.length}`,
        `severity: critical=${criticalCount} major=${majorCount} minor=${minorCount}`,
      ];
      for (const f of findings) {
        lines.push(`- [${f.severity}]${f.location ? ` ${f.location}` : ""}: ${f.detail}`);
      }
      if (commandsExecuted.length > 0) {
        lines.push(`commands_executed: ${commandsExecuted.join(" | ")}`);
      }
      return {
        content: lines.join("\n"),
        metadata: sanitizeJsonMetadata({
          mode,
          status,
          findingCount: findings.length,
          criticalCount,
          majorCount,
          minorCount,
          commandsExecuted,
        }),
      };
    },
  });

  // -------------------------------------------------------------------------
  // solo_status
  // -------------------------------------------------------------------------
  editor.add({
    name: "status",
    description:
      "Update/read the compact Solo DAG progress board: phase, oracle tier, evidence packet, snapshot status, peek quota, escalation state, and latest blind verdict.",
    input: {
      type: "object",
      properties: {
        phase: { type: "string" },
        note: { type: "string" },
      },
      additionalProperties: false,
    },
    options: namespaceOptions,
    execute: async (rawInput: unknown, context: ToolContext) => {
      const input = asRecord(rawInput);
      const sessionID = String(context.sessionID ?? "");
      state.updateStatus(sessionID, {
        ...(typeof input.phase === "string" ? { phase: input.phase } : {}),
        ...(typeof input.note === "string" ? { note: input.note } : {}),
      });
      const base = state.getStatusSnapshot(sessionID);
      const latestTurnId = snapshots.getLatestTurnId();
      let snapshotStatus: Record<string, unknown> | null = null;
      if (latestTurnId) {
        const verification = snapshots.verify(latestTurnId);
        snapshotStatus = {
          turnId: latestTurnId,
          turnFound: verification.turnFound,
          zeroFileMutation: verification.zeroFileMutation,
          massDeletionWarning: verification.massDeletionWarning,
          changedFiles: verification.changedFiles.length,
          linesAdded: verification.linesAdded,
          linesDeleted: verification.linesDeleted,
        };
      }
      const fullStatus: Record<string, any> = sanitizeJsonMetadata({ ...base, snapshot: snapshotStatus });
      return {
        content:
          "SOLO_STATUS\n" +
          `phase=${String(fullStatus.phase ?? "idle")} oracle_tier=${String(fullStatus.oracle_tier ?? "unset")} circuit_breaker=${JSON.stringify(fullStatus.circuit_breaker)}\n` +
          JSON.stringify(fullStatus, null, 2),
        metadata: fullStatus,
      };
    },
  });
}

export function buildRuntimeReceiptWithCircuit(
  verification: Parameters<typeof formatRuntimeReceipt>[0],
  includeCircuitBreaker: boolean,
): string {
  return formatRuntimeReceipt(verification, { includeCircuitBreaker });
}

export { resolveSoloTempDir };
