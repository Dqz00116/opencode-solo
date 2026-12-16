import * as crypto from "node:crypto";
import type { HighRiskResult } from "./safety";
import type {
  CheckFailureState,
  EvidencePacket,
  SnapshotVerification,
  VerdictReport,
} from "./types";
import { splitFileLines } from "./snapshot";

export interface SnapshotStatusSummary {
  turnId: string;
  childSessionID?: string;
  turnFound: boolean;
  zeroFileMutation: boolean;
  massDeletionWarning: boolean;
  changedFiles: number;
  createdFiles: number;
  deletedFiles: number;
  linesAdded: number;
  linesDeleted: number;
  verifiedAt: number;
}

export interface ChildSessionRecord {
  parentID: string;
  agent?: string;
  registeredAt: number;
}

export interface SessionState {
  peekCount: number;
  messageCount: number;
  promptText: string;
  validChildren: Map<string, ChildSessionRecord>;
  lastFailureSignature?: string;
  consecutiveSameFailures: number;
  workerFailureCount: number;
  stalledGradient: boolean;
  shouldEscalateWorker: boolean;
  verdicts: VerdictReport[];
  latestSnapshot?: SnapshotStatusSummary;
  phase: string;
  notes: string[];
}

export interface PeekQuotaResult {
  allowed: boolean;
  peekCount: number;
  remaining: number;
  maxPeeksPerTurn: number;
  reason?: string;
}

export interface StateConfig {
  maxPeeksPerTurn?: number;
  maxPeekLines?: number;
}

export function computeFailureSignature(command: string, output: string, exitCode?: number | null): string {
  const lines = splitFileLines(output ?? "");
  const errorLines = lines
    .filter((l) => /\b(?:error|failed|failure|exception|assert|traceback|fatal|not found|cannot|denied|panic)\b/i.test(l))
    .slice(0, 8);
  const excerpt =
    errorLines.length > 0
      ? errorLines.join("\n")
      : lines.filter((l) => l.trim().length > 0).slice(-4).join("\n");
  const normalizedCommand = command.trim().replace(/\s+/g, " ");
  const payload = `${normalizedCommand}\n${exitCode ?? ""}\n${excerpt}`;
  return crypto.createHash("sha256").update(payload).digest("hex").slice(0, 20);
}

function negatedBefore(text: string, index: number): boolean {
  const prefix = text.slice(Math.max(0, index - 28), index);
  return /\b(?:don'?t|do\s+not|never|avoid|without|no)\s*$/i.test(prefix);
}

function hasAffirmativeMention(prompt: string, re: RegExp): boolean {
  const flags = re.flags.includes("g") ? re.flags : `${re.flags}g`;
  const matcher = new RegExp(re.source, flags);
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(prompt)) !== null) {
    if (!negatedBefore(prompt, match.index)) return true;
    if (match.index === matcher.lastIndex) matcher.lastIndex++;
  }
  return false;
}

export class SoloStateStore {
  readonly maxPeeksPerTurn: number;
  readonly maxPeekLines: number;
  private readonly sessions = new Map<string, SessionState>();
  private readonly childParent = new Map<string, string>();
  private readonly evidenceBySession = new Map<string, EvidencePacket>();
  private latestEvidence: EvidencePacket | null = null;
  private latestVerdictGlobal: VerdictReport | null = null;
  private latestSnapshotGlobal: SnapshotStatusSummary | null = null;

  constructor(config?: StateConfig) {
    this.maxPeeksPerTurn = Math.max(1, config?.maxPeeksPerTurn ?? 3);
    this.maxPeekLines = Math.max(1, config?.maxPeekLines ?? 80);
  }

  getSession(sessionID: string): SessionState {
    const key = String(sessionID ?? "");
    let s = this.sessions.get(key);
    if (!s) {
      s = {
        peekCount: 0,
        messageCount: 0,
        promptText: "",
        validChildren: new Map(),
        consecutiveSameFailures: 0,
        workerFailureCount: 0,
        stalledGradient: false,
        shouldEscalateWorker: false,
        verdicts: [],
        phase: "idle",
        notes: [],
      };
      this.sessions.set(key, s);
    }
    return s;
  }

  registerUserPrompt(sessionID: string, promptText: string): void {
    const s = this.getSession(sessionID);
    s.peekCount = 0;
    s.messageCount = 0;
    s.promptText = String(promptText ?? "").toLowerCase();
    s.lastFailureSignature = undefined;
    s.consecutiveSameFailures = 0;
    s.workerFailureCount = 0;
    s.stalledGradient = false;
    s.shouldEscalateWorker = false;
  }

  consumePeek(sessionID: string): PeekQuotaResult {
    const s = this.getSession(sessionID);
    if (s.peekCount >= this.maxPeeksPerTurn) {
      return {
        allowed: false,
        peekCount: s.peekCount,
        remaining: 0,
        maxPeeksPerTurn: this.maxPeeksPerTurn,
        reason: `solo_peek quota exceeded (${this.maxPeeksPerTurn}/${this.maxPeeksPerTurn} calls used this turn)`,
      };
    }
    s.peekCount += 1;
    return {
      allowed: true,
      peekCount: s.peekCount,
      remaining: this.maxPeeksPerTurn - s.peekCount,
      maxPeeksPerTurn: this.maxPeeksPerTurn,
    };
  }

  getPeekState(sessionID: string): { peekCount: number; remaining: number; maxPeeksPerTurn: number } {
    const s = this.getSession(sessionID);
    return {
      peekCount: s.peekCount,
      remaining: Math.max(0, this.maxPeeksPerTurn - s.peekCount),
      maxPeeksPerTurn: this.maxPeeksPerTurn,
    };
  }

  saveEvidence(packet: EvidencePacket): void {
    this.evidenceBySession.set(packet.sessionID, packet);
    this.latestEvidence = packet;
  }

  getEvidenceFor(sessionID?: string): EvidencePacket | null {
    if (sessionID) {
      const exact = this.evidenceBySession.get(sessionID);
      if (exact) return exact;
    }
    return this.latestEvidence;
  }

  getLatestEvidence(): EvidencePacket | null {
    return this.latestEvidence;
  }

  registerChildSession(parentID: string, childID: string, agent?: string): void {
    const parent = String(parentID ?? "");
    const child = String(childID ?? "").trim();
    if (!child || child === "ses") return;
    const s = this.getSession(parent);
    s.validChildren.set(child, { parentID: parent, agent, registeredAt: Date.now() });
    this.childParent.set(child, parent);
  }

  getParentSession(sessionID: string): string | undefined {
    return this.childParent.get(sessionID);
  }

  isValidChildSession(parentID: string, candidateID: string): boolean {
    if (typeof candidateID !== "string") return false;
    const candidate = candidateID.trim();
    if (candidate !== candidateID) return false;
    if (candidate.length < 4 || candidate.toLowerCase() === "ses") return false;
    const s = this.getSession(parentID);
    return s.validChildren.has(candidate);
  }

  getChildAgent(parentID: string, childID: string): string | undefined {
    return this.getSession(parentID).validChildren.get(childID)?.agent;
  }

  noteCheckFailure(sessionID: string, command: string, output: string, exitCode?: number | null): CheckFailureState {
    const s = this.getSession(sessionID);
    const signature = computeFailureSignature(command, output, exitCode);
    s.consecutiveSameFailures = s.lastFailureSignature === signature ? s.consecutiveSameFailures + 1 : 1;
    s.lastFailureSignature = signature;
    s.workerFailureCount += 1;
    if (s.consecutiveSameFailures >= 2) s.stalledGradient = true;
    if (s.workerFailureCount >= 2 || s.stalledGradient) s.shouldEscalateWorker = true;
    return {
      signature,
      consecutiveSameFailures: s.consecutiveSameFailures,
      workerFailureCount: s.workerFailureCount,
      stalledGradient: s.stalledGradient,
      shouldEscalateWorker: s.shouldEscalateWorker,
    };
  }

  noteCheckSuccess(sessionID: string): void {
    const s = this.getSession(sessionID);
    s.lastFailureSignature = undefined;
    s.consecutiveSameFailures = 0;
    s.workerFailureCount = 0;
    s.stalledGradient = false;
    s.shouldEscalateWorker = false;
  }

  noteWorkerFailure(sessionID: string): CheckFailureState {
    const s = this.getSession(sessionID);
    s.workerFailureCount += 1;
    if (s.workerFailureCount >= 2) s.shouldEscalateWorker = true;
    if (s.stalledGradient) s.shouldEscalateWorker = true;
    return {
      signature: s.lastFailureSignature ?? "",
      consecutiveSameFailures: s.consecutiveSameFailures,
      workerFailureCount: s.workerFailureCount,
      stalledGradient: s.stalledGradient,
      shouldEscalateWorker: s.shouldEscalateWorker,
    };
  }

  isStalledGradient(sessionID: string): boolean {
    return this.getSession(sessionID).stalledGradient;
  }

  shouldEscalate(sessionID: string): boolean {
    const s = this.getSession(sessionID);
    return s.shouldEscalateWorker || s.stalledGradient;
  }

  shouldEscalateGlobal(): boolean {
    for (const s of this.sessions.values()) {
      if (s.shouldEscalateWorker || s.stalledGradient) return true;
    }
    return false;
  }

  getCircuitState(sessionID: string): {
    consecutiveSameFailures: number;
    workerFailureCount: number;
    stalledGradient: boolean;
    shouldEscalateWorker: boolean;
    lastFailureSignature?: string;
  } {
    const s = this.getSession(sessionID);
    return {
      consecutiveSameFailures: s.consecutiveSameFailures,
      workerFailureCount: s.workerFailureCount,
      stalledGradient: s.stalledGradient,
      shouldEscalateWorker: s.shouldEscalateWorker,
      lastFailureSignature: s.lastFailureSignature,
    };
  }

  promptTextsForAuthorization(sessionID: string): string[] {
    const prompts: string[] = [];
    const own = this.getSession(sessionID).promptText;
    if (own) prompts.push(own);
    const parent = this.childParent.get(sessionID);
    if (parent) {
      const parentPrompt = this.getSession(parent).promptText;
      if (parentPrompt && !prompts.includes(parentPrompt)) prompts.push(parentPrompt);
    }
    return prompts;
  }

  isHighRiskAuthorized(sessionID: string, risk: HighRiskResult): boolean {
    if (!risk.highRisk) return true;
    const prompts = this.promptTextsForAuthorization(sessionID);
    if (prompts.length === 0) return false;
    return prompts.some((prompt) => this.promptAuthorizes(prompt, risk));
  }

  private promptAuthorizes(prompt: string, risk: HighRiskResult): boolean {
    if (risk.command) {
      const exact = risk.command.trim().toLowerCase();
      if (exact.length >= 4) {
        const idx = prompt.indexOf(exact);
        if (idx >= 0 && !negatedBefore(prompt, idx)) return true;
      }
    }
    switch (risk.category) {
      case "vcs_commit":
        return hasAffirmativeMention(prompt, /\b(?:git\s+commit|svn\s+commit|commit)(?:\s|$|["'`.,;:!?])/i);
      case "vcs_push":
        return hasAffirmativeMention(prompt, /\b(?:git\s+push|push)(?:\s|$|["'`.,;:!?])/i);
      case "vcs_destructive":
        return (
          hasAffirmativeMention(prompt, /\bgit\s+reset\s+--hard\b/i) ||
          hasAffirmativeMention(prompt, /\bgit\s+clean\b/i) ||
          hasAffirmativeMention(prompt, /\bsvn\s+revert\b/i)
        );
      case "asset_delete": {
        if (risk.assetPaths.length === 0) return false;
        const deleteAllowed = hasAffirmativeMention(prompt, /\b(?:delete|remove|rm|del|erase|svn\s+delete)\b/i);
        if (!deleteAllowed) return false;
        return risk.assetPaths.some((p) => {
          const base = p.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
          return base.length > 0 && prompt.includes(base);
        });
      }
      case "config_overwrite":
        return (
          /config[\\/]opencode[\\/]opencode\.jsonc?/i.test(prompt) &&
          hasAffirmativeMention(prompt, /\b(?:overwrite|edit|write|update|replace)\b/i)
        );
      default:
        return false;
    }
  }

  recordVerdict(report: VerdictReport): void {
    const s = this.getSession(report.sessionID);
    s.verdicts.push(report);
    if (s.verdicts.length > 25) s.verdicts.splice(0, s.verdicts.length - 25);
    this.latestVerdictGlobal = report;
  }

  getLatestVerdict(sessionID?: string): VerdictReport | null {
    if (sessionID) {
      const list = this.getSession(sessionID).verdicts;
      if (list.length > 0) return list[list.length - 1]!;
    }
    return this.latestVerdictGlobal;
  }

  recordSnapshotVerification(
    sessionID: string,
    verification: SnapshotVerification,
    childSessionID?: string,
  ): SnapshotStatusSummary {
    const summary: SnapshotStatusSummary = {
      turnId: verification.turnId,
      ...(childSessionID ? { childSessionID } : {}),
      turnFound: verification.turnFound,
      zeroFileMutation: verification.zeroFileMutation,
      massDeletionWarning: verification.massDeletionWarning,
      changedFiles: verification.changedFiles.length,
      createdFiles: verification.createdFiles.length,
      deletedFiles: verification.deletedFiles.length,
      linesAdded: verification.linesAdded,
      linesDeleted: verification.linesDeleted,
      verifiedAt: Date.now(),
    };
    const s = this.getSession(sessionID);
    s.latestSnapshot = summary;
    this.latestSnapshotGlobal = summary;
    return summary;
  }

  getLatestSnapshotStatus(sessionID?: string): SnapshotStatusSummary | null {
    if (sessionID) {
      const own = this.getSession(sessionID).latestSnapshot;
      if (own) return own;
    }
    return this.latestSnapshotGlobal;
  }

  setMessageCount(sessionID: string, count: number): void {
    this.getSession(sessionID).messageCount = Number.isFinite(count) ? Math.max(0, count) : 0;
  }

  getMessageCount(sessionID: string): number {
    return this.getSession(sessionID).messageCount;
  }

  updateStatus(sessionID: string, update: { phase?: string; note?: string }): void {
    const s = this.getSession(sessionID);
    if (typeof update.phase === "string" && update.phase.trim().length > 0) {
      s.phase = update.phase.trim();
    }
    if (typeof update.note === "string" && update.note.trim().length > 0) {
      s.notes.push(update.note.trim());
      if (s.notes.length > 20) s.notes.splice(0, s.notes.length - 20);
    }
  }

  getStatusSnapshot(sessionID: string): Record<string, unknown> {
    const s = this.getSession(sessionID);
    const packet = this.getEvidenceFor(sessionID);
    const verdict = this.getLatestVerdict(sessionID);
    return {
      sessionID,
      phase: s.phase,
      notes: s.notes.slice(-5),
      peek: {
        used: s.peekCount,
        remaining: Math.max(0, this.maxPeeksPerTurn - s.peekCount),
        max: this.maxPeeksPerTurn,
      },
      oracle_tier: packet?.oracleTier ?? null,
      evidence_packet: packet
        ? {
            id: packet.id,
            summary: packet.summary,
            slice_count: packet.slices.length,
            hypotheses: packet.hypotheses.length,
          }
        : null,
      circuit_breaker: {
        stalled_gradient: s.stalledGradient,
        should_escalate_worker: s.shouldEscalateWorker,
        worker_failure_count: s.workerFailureCount,
        consecutive_same_failures: s.consecutiveSameFailures,
      },
      latest_verdict: verdict
        ? {
            mode: verdict.mode,
            status: verdict.status,
            findings: verdict.findings.length,
          }
        : null,
      latest_snapshot: this.getLatestSnapshotStatus(sessionID),
      verdict_count: s.verdicts.length,
      valid_child_sessions: s.validChildren.size,
    };
  }
}
