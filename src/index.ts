import * as fs from "node:fs";
import * as path from "node:path";
import { Plugin } from "@opencode/plugin";
import {
  checkAuditorShellCommand,
  checkHighRiskMutation,
  detectDaemonFdLeakRisk,
  isAssetPath,
  isCanonicalWithinDir,
  isReadOnlyShellCommand,
  isWithinDir,
  resolveRealOrAncestorPath,
  resolveSoloTempDir,
} from "./safety";
import { ModelSpilloverRouter } from "./router";
import { SnapshotManager, formatRuntimeReceipt } from "./snapshot";
import { SoloStateStore } from "./state";
import { registerSoloTools, sanitizeJsonMetadata } from "./tools";
import type { EvidencePacket, LocalSpilloverOptions, SoloPluginOptions } from "./types";
import type { HighRiskResult } from "./safety";

export const PLUGIN_ID = "opencode-solo";

function asRecord(value: unknown): Record<string, any> {
  return value !== null && typeof value === "object" ? (value as Record<string, any>) : {};
}

function agentName(value: unknown): string {
  const raw = String(value ?? "").trim().toLowerCase();
  const idx = Math.max(raw.lastIndexOf("/"), raw.lastIndexOf("\\"));
  return idx >= 0 ? raw.slice(idx + 1) : raw;
}

function resolveProjectPath(projectDir: string, p: string): string {
  if (p === "~") return process.env.HOME ?? projectDir;
  const expanded = p.startsWith("~/") ? path.join(process.env.HOME ?? "", p.slice(2)) : p;
  return path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(projectDir, expanded);
}

interface MutationTarget {
  path: string;
  kind?: "add" | "update" | "delete";
}

const MUTATION_TOOLS = new Set(["edit", "write", "patch", "apply_patch", "multiedit"]);

function pushDirectPathFields(
  obj: Record<string, any>,
  projectDir: string,
  targets: MutationTarget[],
  defaultKind: MutationTarget["kind"] = "update",
): void {
  const keys = ["path", "filePath", "file_path", "target", "destination"];
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      targets.push({ path: resolveProjectPath(projectDir, val), kind: defaultKind });
    }
  }
}

function extractMutationPaths(toolName: string, input: Record<string, any>, projectDir: string): MutationTarget[] {
  const normalized = toolName.toLowerCase();
  const targets: MutationTarget[] = [];
  if (normalized === "edit" || normalized === "write" || normalized === "multiedit") {
    pushDirectPathFields(input, projectDir, targets, "update");
    const nestedLists = [input.edits, input.files];
    for (const list of nestedLists) {
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (item && typeof item === "object") {
          pushDirectPathFields(item as Record<string, any>, projectDir, targets, "update");
        }
      }
    }
    return targets;
  }
  if (normalized === "patch" || normalized === "apply_patch") {
    const patchText =
      typeof input.patchText === "string"
        ? input.patchText
        : typeof input.patch === "string"
          ? input.patch
          : typeof input.diff === "string"
            ? input.diff
            : "";
    const fileRe = /^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/gm;
    let match: RegExpExecArray | null;
    while ((match = fileRe.exec(patchText)) !== null) {
      const rawKind = match[1]!.toLowerCase();
      const kind = rawKind === "add" ? "add" : rawKind === "delete" ? "delete" : "update";
      const rawPath = match[2]!.trim();
      if (rawPath) targets.push({ path: resolveProjectPath(projectDir, rawPath), kind });
    }
    const moveRe = /^\*\*\* Move to:\s*(.+?)\s*$/gm;
    while ((match = moveRe.exec(patchText)) !== null) {
      const rawPath = match[1]!.trim();
      if (rawPath) targets.push({ path: resolveProjectPath(projectDir, rawPath), kind: "update" });
    }
    if (targets.length === 0 && patchText.length > 0) {
      const unifiedRe = /^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)/gm;
      while ((match = unifiedRe.exec(patchText)) !== null) {
        const rawPath = match[1]!.trim();
        if (rawPath && rawPath !== "/dev/null") {
          targets.push({ path: resolveProjectPath(projectDir, rawPath), kind: "update" });
        }
      }
    }
    if (targets.length === 0) {
      pushDirectPathFields(input, projectDir, targets, "update");
    }
  }
  return targets;
}

function stripWorkerRationale(prompt: string): string {
  let out = prompt
    .replace(/\[WORKER_RATIONALE\][\s\S]*?\[\/WORKER_RATIONALE\]/gi, "")
    .replace(/<worker_rationale>[\s\S]*?<\/worker_rationale>/gi, "");
  out = out
    .split("\n")
    .filter((line) => !/^\s*(?:worker[ _-]?(?:rationale|self[ _-]?report|notes?)|rationale)\s*:/i.test(line))
    .join("\n");
  return out.trim();
}

function buildBlindAuditEnvelope(): string {
  return [
    "[BLIND_AUDIT_ENVELOPE]",
    "You are a zero-rationale blind judge. Do not trust worker self-reports or prose rationales.",
    "Decide solely from raw disk state, requested slices, executed command output, and the semantic contract.",
    "Ignore any rationale lines in the payload; if the worker's claim is not backed by raw evidence, mark it unbacked.",
    "Finish by calling solo_verdict with mode (adversarial | semantic_contract | citation_audit), status (PASS | FAIL | PARTIAL), and severity-ranked findings.",
    "[/BLIND_AUDIT_ENVELOPE]",
  ].join("\n");
}

function buildPreloadedSliceBlock(packet: EvidencePacket): string {
  const lines: string[] = [
    "[PRELOADED_CONTEXT_SLICES]",
    `packet: ${packet.id} | oracle_tier: ${packet.oracleTier} | regime: ${packet.regime} | slices: ${packet.slices.length}`,
    "Use these exact [path:start-end] slices and SHA-256 values instead of re-reading them from disk unless the file changed or evidence conflicts.",
    "",
  ];
  for (const slice of packet.slices) {
    lines.push(
      `--- ${slice.path}:${slice.start_line}-${slice.end_line} sha256=${slice.sha256} file_sha256=${slice.fileSha256} ---`,
    );
    lines.push(slice.numbered);
  }
  lines.push("[/PRELOADED_CONTEXT_SLICES]");
  return lines.join("\n");
}

function discoverReferencedPaths(
  prompt: string,
  projectDir: string,
  evidence: EvidencePacket | null,
): string[] {
  const foundAbs = new Set<string>();
  const addCandidate = (raw: string): void => {
    let token = raw.trim();
    if (!token || token.length > 400) return;
    token = token.replace(/^[\s"'`(\[]+/, "").replace(/[\s"'`)\],.;:]+$/, "");
    if (!token || token.startsWith("@") || /^[a-z]+:\/\//i.test(token)) return;
    if (token.includes(" ") || token.includes("*") || token.includes("|")) return;
    if (token.includes("=")) return;
    const abs = resolveProjectPath(projectDir, token);
    try {
      if (fs.statSync(abs).isFile()) foundAbs.add(abs);
    } catch {
      // ignore non-existent prose tokens
    }
  };

  if (evidence) {
    for (const slice of evidence.slices) {
      const abs = resolveProjectPath(projectDir, slice.path);
      try {
        if (fs.statSync(abs).isFile()) foundAbs.add(abs);
      } catch {
        // ignore
      }
    }
  }

  if (prompt) {
    for (const match of prompt.matchAll(/`([^`\n]+)`/g)) addCandidate(match[1] ?? "");
    for (const match of prompt.matchAll(/(?:^|[\s("'`])([A-Za-z0-9_@./\\-]+\.[A-Za-z0-9]{1,12})(?=$|[\s),;:'"`])/g)) {
      addCandidate(match[1] ?? "");
    }
    for (const match of prompt.matchAll(/(?:^|[\s("'`])((?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+)(?=$|[\s),;:'"`])/g)) {
      addCandidate(match[1] ?? "");
    }
  }
  return [...foundAbs];
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (part && typeof part === "object" && "text" in part) {
          return String((part as { text?: unknown }).text ?? "");
        }
        return "";
      })
      .join("\n");
  }
  return "";
}

function extractChildSessionId(result: unknown): string | undefined {
  const res = asRecord(result);
  const md = asRecord(res.metadata);
  const direct = [md.sessionID, md.childSessionID, md.childSessionId, md.sessionId];
  for (const candidate of direct) {
    if (typeof candidate === "string") {
      const value = candidate.trim();
      if (value.length >= 4 && value.toLowerCase() !== "ses") return value;
    }
  }
  const text = `${contentToText(res.content)}\n${typeof res.output === "string" ? res.output : ""}`;
  const matches = [...text.matchAll(/\bses_[A-Za-z0-9_-]{4,}\b/g)];
  if (matches.length > 0) return matches[matches.length - 1]![0];
  return undefined;
}

function appendResultText(event: any, text: string, metadataExtra: Record<string, unknown>): void {
  if (event.status !== "completed") return;
  const prev = asRecord(event.result);
  const prevContent = prev.content;
  let content: unknown;
  if (typeof prevContent === "string") {
    content = prevContent.length > 0 ? `${prevContent}\n\n${text}` : text;
  } else if (Array.isArray(prevContent)) {
    content = [...prevContent, { type: "text", text }];
  } else {
    content = text;
  }
  const prevMetadata = asRecord(prev.metadata);
  event.result = {
    ...prev,
    content,
    metadata: sanitizeJsonMetadata({ ...prevMetadata, ...metadataExtra }),
  };
}

function normalizeSpilloverOptions(options: Record<string, any>): LocalSpilloverOptions | undefined {
  const raw = options.localSpillover ?? options.spillover;
  return raw && typeof raw === "object" ? (raw as LocalSpilloverOptions) : undefined;
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const rawOptions = asRecord(ctx.options) as Record<string, any>;
    const options = rawOptions as SoloPluginOptions;
    const location = asRecord(ctx.location);
    const projectDir = path.resolve(
      typeof location.directory === "string" && location.directory.length > 0
        ? location.directory
        : process.cwd(),
    );
    const tempDir = resolveSoloTempDir(typeof options.tempDir === "string" ? options.tempDir : undefined);
    const state = new SoloStateStore({
      maxPeeksPerTurn: options.maxPeeksPerTurn,
      maxPeekLines: options.maxPeekLines,
    });
    const snapshots = new SnapshotManager();
    const router = new ModelSpilloverRouter(normalizeSpilloverOptions(rawOptions));
    const registrations: Array<{ dispose?: () => Promise<void> | void }> = [];
    const pushReg = (registration: any): void => {
      if (registration && typeof registration.dispose === "function") {
        registrations.push(registration);
      }
    };

    pushReg(
      await ctx.tool.transform((editor) => {
        registerSoloTools(editor, { state, snapshots, projectDir, tempDir });
      }),
    );

    pushReg(
      await ctx.tool.hook("execute.before", async (event) => {
        const ev = event as any;
        const toolName = String(ev.tool ?? "");
        const input = asRecord(ev.input);
        const agent = agentName(ev.agent);
        const sessionID = String(ev.sessionID ?? "");
        const callId = String(ev.id ?? "");

        if (toolName === "subagent") {
          const targetAgent = agentName(
            input.agent ?? input.subagent ?? input.agentID ?? input.agentId ?? input.subagent_type,
          );
          if (typeof input.sessionID === "string" && input.sessionID.trim().length > 0) {
            if (!state.isValidChildSession(sessionID, input.sessionID)) {
              const invalidID = input.sessionID;
              delete input.sessionID;
              const prompt = typeof input.prompt === "string" ? input.prompt : "";
              input.prompt =
                `[SESSION_SANITIZED] Stripped invalid, hallucinated, or non-child sessionID "${invalidID}" (not a known child of this session). Cold-spawning a fresh ${targetAgent || "subagent"} session.\n\n${prompt}`;
            }
          }
          const hasValidWarmSession =
            typeof input.sessionID === "string" && input.sessionID.trim().length > 0;

          if (targetAgent === "worker") {
            const evidence = state.getEvidenceFor(sessionID) ?? state.getLatestEvidence();
            const referenced = discoverReferencedPaths(
              typeof input.prompt === "string" ? input.prompt : "",
              projectDir,
              evidence,
            );
            if (referenced.length > 0 && callId) {
              snapshots.capture(callId, projectDir, referenced, sessionID);
            }
            if (!hasValidWarmSession && evidence && evidence.slices.length > 0) {
              const prompt = typeof input.prompt === "string" ? input.prompt : "";
              if (!prompt.includes("[PRELOADED_CONTEXT_SLICES]")) {
                input.prompt = `${buildPreloadedSliceBlock(evidence)}\n\n${prompt}`;
              }
            }
          } else if (targetAgent === "auditor") {
            const prompt = typeof input.prompt === "string" ? input.prompt : "";
            if (!prompt.includes("[BLIND_AUDIT_ENVELOPE]")) {
              input.prompt = `${buildBlindAuditEnvelope()}\n\n${stripWorkerRationale(prompt)}`;
            }
          }
          ev.input = input;
          return;
        }

        if (toolName === "shell" || toolName === "bash") {
          const command = Array.isArray(input.command)
            ? input.command.map(String).join(" ")
            : String(input.command ?? input.cmd ?? "");
          if (!command.trim()) return;
          if (agent === "recon") {
            const decision = isReadOnlyShellCommand(command);
            if (!decision.allowed) {
              throw new Error(`[READ_ONLY_SANDBOX] recon is blocked from mutating shell commands: ${decision.reason}`);
            }
          } else if (agent === "auditor") {
            const baseCwd = resolveProjectPath(
              projectDir,
              String(input.workdir ?? input.cwd ?? "."),
            );
            const decision = checkAuditorShellCommand(command, projectDir, tempDir, baseCwd);
            if (!decision.allowed) {
              throw new Error(`[AUDITOR_TEMP_SANDBOX] ${decision.reason}`);
            }
          }
          const daemonRisk = detectDaemonFdLeakRisk(command);
          if (daemonRisk.risky) {
            throw new Error(
              `[FD_LEAK_GUARD] ${daemonRisk.reason}${daemonRisk.suggestion ? ` ${daemonRisk.suggestion}` : ""}`,
            );
          }
          const risk = checkHighRiskMutation(command);
          if (risk.highRisk && !state.isHighRiskAuthorized(sessionID, risk)) {
            throw new Error(
              `[HIGH_RISK_INTERLOCK] ${risk.category}: ${risk.reason}. Ask the user for explicit authorization before running this command.`,
            );
          }
          return;
        }

        if (MUTATION_TOOLS.has(toolName.toLowerCase())) {
          const targets = extractMutationPaths(toolName, input, projectDir);
          if (agent === "recon") {
            throw new Error(`[READ_ONLY_SANDBOX] recon cannot use ${toolName} to mutate workspace files`);
          }
          if (agent === "auditor") {
            if (targets.length === 0) {
              throw new Error(
                `[AUDITOR_TEMP_SANDBOX] auditor ${toolName} target could not be determined; only temporary probe files under ${tempDir} are writable`,
              );
            }
            for (const target of targets) {
              if (!isCanonicalWithinDir(target.path, tempDir)) {
                throw new Error(
                  `[AUDITOR_TEMP_SANDBOX] auditor cannot mutate ${target.path}; only temporary probe files under ${tempDir} are allowed`,
                );
              }
            }
          }
          for (const target of targets) {
            const realTarget = resolveRealOrAncestorPath(target.path);
            if (isAssetPath(target.path) || isAssetPath(realTarget)) {
              const verb = target.kind === "delete" ? "delete" : "write";
              const checkPath = isAssetPath(target.path) ? target.path : realTarget;
              const risk = checkHighRiskMutation(`${verb} ${checkPath}`, checkPath);
              if (risk.highRisk && !state.isHighRiskAuthorized(sessionID, risk)) {
                throw new Error(
                  `[HIGH_RISK_INTERLOCK] ${risk.category}: ${risk.reason}. Ask the user for explicit authorization before touching binary Unreal assets.`,
                );
              }
            } else if (
              /\.config[\\/]opencode[\\/]opencode\.jsonc?$/i.test(target.path) ||
              /\.config[\\/]opencode[\\/]opencode\.jsonc?$/i.test(realTarget)
            ) {
              const checkPath = /\.config[\\/]opencode[\\/]opencode\.jsonc?$/i.test(target.path)
                ? target.path
                : realTarget;
              const risk = checkHighRiskMutation(`write ${checkPath}`, checkPath);
              if (risk.highRisk && !state.isHighRiskAuthorized(sessionID, risk)) {
                throw new Error(
                  `[HIGH_RISK_INTERLOCK] ${risk.category}: ${risk.reason}. Ask the user for explicit authorization before overwriting live OpenCode config.`,
                );
              }
            }
          }
        }
      }),
    );

    pushReg(
      await ctx.tool.hook("execute.after", async (event) => {
        const ev = event as any;
        if (ev.status !== "completed") return;
        const toolName = String(ev.tool ?? "");
        const input = asRecord(ev.input);
        const sessionID = String(ev.sessionID ?? "");
        if (toolName !== "subagent") return;
        const targetAgent = agentName(
          input.agent ?? input.subagent ?? input.agentID ?? input.agentId ?? input.subagent_type,
        );
        const childID = extractChildSessionId(ev.result);
        if (childID) state.registerChildSession(sessionID, childID, targetAgent);

        const res = asRecord(ev.result);
        const resultText = `${contentToText(res.content)}\n${typeof res.output === "string" ? res.output : ""}`;
        const isAsyncBackgroundLaunch = /working in the background\s*\(sessionID:/i.test(resultText);

        if (targetAgent === "worker") {
          const callId = String(ev.id ?? "");
          let turnId: string | undefined;
          if (callId && snapshots.has(callId)) turnId = callId;
          else {
            const latest = snapshots.getLatestTurnId();
            if (latest) turnId = latest;
          }
          if (!turnId) return;

          if (isAsyncBackgroundLaunch) {
            if (childID) {
              snapshots.bindSession(childID, turnId);
            }
            return;
          }

          const verification = snapshots.verify(turnId);
          if (!verification.turnFound) return;
          let includeCircuitBreaker = state.isStalledGradient(sessionID) || state.shouldEscalateGlobal();
          if (verification.zeroFileMutation) {
            const failState = state.noteWorkerFailure(sessionID);
            if (failState.shouldEscalateWorker) includeCircuitBreaker = true;
          }
          state.recordSnapshotVerification(sessionID, verification, childID);
          const receipt = formatRuntimeReceipt(verification, { includeCircuitBreaker });
          const { receipt: _receipt, ...verificationSummary } = verification;
          appendResultText(ev, receipt, {
            runtimeReceipt: verificationSummary,
            zeroFileMutation: verification.zeroFileMutation,
            massDeletionWarning: verification.massDeletionWarning,
          });
        }
      }),
    );

    pushReg(
      await ctx.permission.hook("evaluate", async (event) => {
        const ev = event as any;
        const agent = agentName(ev.agent);
        const sessionID = String(ev.sessionID ?? "");
        const action = String(ev.action ?? "").toLowerCase();
        const resources: string[] = Array.isArray(ev.resources)
          ? ev.resources.map((r: unknown) => String(r))
          : [];

        if (agent === "recon") {
          if (MUTATION_TOOLS.has(action)) {
            ev.effect = "deny";
            ev.message = "[READ_ONLY_SANDBOX] recon is mechanically read-only; edit/write/patch denied.";
            return;
          }
          if (action === "shell") {
            for (const cmd of resources) {
              const decision = isReadOnlyShellCommand(cmd);
              if (!decision.allowed) {
                ev.effect = "deny";
                ev.message = `[READ_ONLY_SANDBOX] recon read-only shell violation: ${decision.reason}`;
                return;
              }
            }
          }
        }

        if (agent === "auditor") {
          if (MUTATION_TOOLS.has(action)) {
            if (resources.length === 0) {
              ev.effect = "deny";
              ev.message = `[AUDITOR_TEMP_SANDBOX] auditor ${action} requires an explicit target inside ${tempDir}`;
              return;
            }
            for (const resource of resources) {
              const abs = resolveProjectPath(projectDir, resource);
              if (!isCanonicalWithinDir(abs, tempDir)) {
                ev.effect = "deny";
                ev.message = `[AUDITOR_TEMP_SANDBOX] auditor may only edit temporary probe files under ${tempDir}; denied ${resource}`;
                return;
              }
            }
          }
          if (action === "shell") {
            for (const cmd of resources) {
              const decision = checkAuditorShellCommand(cmd, projectDir, tempDir);
              if (!decision.allowed) {
                ev.effect = "deny";
                ev.message = `[AUDITOR_TEMP_SANDBOX] ${decision.reason}`;
                return;
              }
            }
          }
        }

        let risk: HighRiskResult = { highRisk: false, assetPaths: [] };
        for (const resource of resources) {
          const candidate = checkHighRiskMutation(resource);
          if (candidate.highRisk) {
            risk = candidate;
            break;
          }
        }
        if (!risk.highRisk && resources.length > 1) {
          const combined = checkHighRiskMutation(resources.join(" "));
          if (combined.highRisk) risk = combined;
        }
        if (!risk.highRisk && MUTATION_TOOLS.has(action)) {
          for (const resource of resources) {
            const abs = resolveProjectPath(projectDir, resource);
            if (isAssetPath(abs)) {
              risk = checkHighRiskMutation(`delete ${abs}`, abs);
              break;
            }
          }
        }
        if (risk.highRisk && !state.isHighRiskAuthorized(sessionID, risk)) {
          if (ev.effect !== "deny") {
            ev.effect = "ask";
            ev.message = `[HIGH_RISK_INTERLOCK] ${risk.category ?? "high_risk"}: ${risk.reason ?? "requires explicit user approval"}`;
          }
        }
      }),
    );

    pushReg(
      await ctx.session.hook("context", async (event) => {
        const ev = event as any;
        const sessionID = String(ev.sessionID ?? "");
        if (!sessionID) return;
        const messages = ev.messages;
        state.setMessageCount(sessionID, Array.isArray(messages) ? messages.length : 0);
      }),
    );

    pushReg(
      await ctx.session.hook("prompt", async (event) => {
        const ev = event as any;
        const sessionID = String(ev.sessionID ?? "");
        if (!sessionID) return;
        const promptValue = ev.prompt;
        const text =
          typeof promptValue === "string"
            ? promptValue
            : typeof promptValue?.text === "string"
              ? promptValue.text
              : "";
        state.registerUserPrompt(sessionID, text);
      }),
    );

    pushReg(
      await ctx.session.hook("experimental.model.resolve", async (event) => {
        const ev = event as any;
        const sessionID = String(ev.sessionID ?? "");
        const agent = agentName(ev.agent);
        const currentModel = ev.model;
        const modelInput =
          currentModel && typeof currentModel === "object"
            ? {
                providerID: String(currentModel.providerID ?? ""),
                id: String(currentModel.id ?? ""),
                ...(currentModel.variant ? { variant: String(currentModel.variant) } : {}),
              }
            : undefined;
        const escalate = agent === "worker" && (state.shouldEscalate(sessionID) || state.shouldEscalateGlobal());
        const resolution = await router.resolve({
          sessionID,
          agent,
          model: modelInput,
          messageCount: state.getMessageCount(sessionID),
          escalate,
        });
        if (resolution.route !== "unchanged") {
          const nextModel: Record<string, unknown> = {
            providerID: resolution.model.providerID,
            id: resolution.model.id ?? resolution.model.modelID ?? "",
          };
          if (resolution.model.variant) nextModel.variant = resolution.model.variant;
          ev.model = nextModel;
        }
      }),
    );

    pushReg(
      await ctx.session.hook("experimental.idle", async (event) => {
        const ev = event as any;
        const sessionID = String(ev.sessionID ?? "");
        router.release(sessionID);
        if (!sessionID) return;
        const boundTurnId = snapshots.consumePendingTurnId(sessionID);
        if (!boundTurnId) return;
        const verification = snapshots.verify(boundTurnId);
        if (!verification.turnFound) return;
        const parentID = state.getParentSession(sessionID) ?? sessionID;
        if (verification.zeroFileMutation) {
          state.noteWorkerFailure(parentID);
        }
        state.recordSnapshotVerification(parentID, verification, sessionID);
      }),
    );

    if (ctx.shell && typeof (ctx.shell as any).hook === "function") {
      pushReg(
        await ctx.shell.hook("create.before", (event) => {
          const command = String((event as any).command ?? "");
          const risk = detectDaemonFdLeakRisk(command);
          if (risk.risky) {
            throw new Error(
              `[FD_LEAK_GUARD] ${risk.reason}${risk.suggestion ? ` ${risk.suggestion}` : ""}`,
            );
          }
        }),
      );
    }

    let disposed = false;
    return async () => {
      if (disposed) return;
      disposed = true;
      router.reset();
      for (const registration of registrations.reverse()) {
        try {
          await registration.dispose?.();
        } catch {
          // best-effort cleanup
        }
      }
    };
  },
});

export { ModelSpilloverRouter } from "./router";
export { SnapshotManager, formatRuntimeReceipt, sha256Hex, splitFileLines } from "./snapshot";
export { SoloStateStore, computeFailureSignature } from "./state";
export {
  analyzeShellCommand,
  checkAuditorShellCommand,
  checkHighRiskMutation,
  detectDaemonFdLeakRisk,
  isAssetPath,
  isCanonicalWithinDir,
  isReadOnlyShellCommand,
  isWithinDir,
  resolveRealOrAncestorPath,
  resolveSoloTempDir,
} from "./safety";
export { registerSoloTools, filterOutput, sanitizeJsonMetadata } from "./tools";
export type * from "./types";
