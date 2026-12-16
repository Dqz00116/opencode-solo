import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  FileChangeReport,
  FileSnapshot,
  SnapshotVerification,
  TurnSnapshot,
} from "./types";

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

export function splitFileLines(text: string): string[] {
  if (text.length === 0) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function computeLineDelta(oldLines: string[], newLines: string[]): { added: number; deleted: number } {
  if (oldLines.length === 0) return { added: newLines.length, deleted: 0 };
  if (newLines.length === 0) return { added: 0, deleted: oldLines.length };
  if (oldLines.length * newLines.length <= 4_000_000) {
    let prev = new Array<number>(newLines.length + 1).fill(0);
    let cur = new Array<number>(newLines.length + 1).fill(0);
    for (let i = 1; i <= oldLines.length; i++) {
      cur[0] = 0;
      for (let j = 1; j <= newLines.length; j++) {
        if (oldLines[i - 1] === newLines[j - 1]) cur[j] = prev[j - 1]! + 1;
        else cur[j] = Math.max(prev[j]!, cur[j - 1]!);
      }
      const tmp = prev;
      prev = cur;
      cur = tmp;
    }
    const common = prev[newLines.length]!;
    return { added: newLines.length - common, deleted: oldLines.length - common };
  }
  const oldCounts = new Map<string, number>();
  for (const line of oldLines) oldCounts.set(line, (oldCounts.get(line) ?? 0) + 1);
  let added = 0;
  let matched = 0;
  for (const line of newLines) {
    const n = oldCounts.get(line) ?? 0;
    if (n > 0) {
      oldCounts.set(line, n - 1);
      matched++;
    } else {
      added++;
    }
  }
  return { added, deleted: oldLines.length - matched };
}

const CONFIG_LIKE_EXT = /\.(?:ini|json|jsonc|toml|yaml|yml|cfg|conf|xml|uplugin|uproject|csproj|props|targets)$/i;

export interface RollbackResult {
  turnId: string;
  turnFound: boolean;
  restored: string[];
  removed: string[];
  durationMs: number;
}

export interface ReceiptOptions {
  includeCircuitBreaker?: boolean;
  circuitBreakerReason?: string;
}

export function formatRuntimeReceipt(v: SnapshotVerification, options?: ReceiptOptions): string {
  const lines: string[] = [];
  lines.push(
    `[RUNTIME_RECEIPT] turn=${v.turnId || "none"} target_files=${v.files.length} changed=${v.changedFiles.length} created=${v.createdFiles.length} deleted=${v.deletedFiles.length} unchanged=${v.unchangedFiles.length} lines_added=${v.linesAdded} lines_deleted=${v.linesDeleted}`,
  );
  if (v.zeroFileMutation) {
    lines.push(
      "ZERO_FILE_MUTATION: worker completed with 0 byte mutations on target files (phantom edit detected).",
    );
  }
  if (v.massDeletionWarning) {
    lines.push(`MASS_DELETION_WARNING: ${v.massDeletionReasons.join("; ")}`);
  }
  if (options?.includeCircuitBreaker) {
    lines.push(
      `[CIRCUIT_BREAKER: STALLED_GRADIENT] ${options.circuitBreakerReason ?? "Repeated identical failure signature or >=2 failed worker attempts; escalate worker to strong model."}`,
    );
  }
  const changed = v.files.filter((f) => f.status !== "unchanged");
  if (changed.length > 0) {
    for (const f of changed) {
      lines.push(
        `  - ${f.relPath}: ${f.status} (+${f.linesAdded}/-${f.linesDeleted}) sha256=${f.sha256Before ?? "none"} -> ${f.sha256After ?? "none"}`,
      );
    }
  }
  return lines.join("\n");
}

function relPathFor(rootDir: string, absPath: string): string {
  const rel = path.relative(rootDir, absPath);
  if (rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return absPath;
}

export class SnapshotManager {
  private readonly snapshots = new Map<string, TurnSnapshot>();
  private readonly sessionToTurn = new Map<string, string>();
  private readonly pendingAsyncSessions = new Set<string>();
  private latestTurnId: string | null = null;
  private counter = 0;

  private resolveTurnId(turnId?: string): string {
    const requested = turnId ?? this.latestTurnId ?? "";
    if (!requested) return "";
    if (this.snapshots.has(requested)) return requested;
    return this.sessionToTurn.get(requested) ?? requested;
  }

  nextTurnId(prefix = "turn"): string {
    this.counter++;
    return `${prefix}_${Date.now().toString(36)}_${this.counter}`;
  }

  has(turnId: string): boolean {
    if (this.snapshots.has(turnId)) return true;
    const mapped = this.sessionToTurn.get(turnId);
    return mapped !== undefined && this.snapshots.has(mapped);
  }

  bindSession(sessionID: string, turnId: string): boolean {
    const sid = String(sessionID ?? "").trim();
    const resolved = this.resolveTurnId(turnId);
    if (!sid || !resolved || !this.snapshots.has(resolved)) return false;
    this.sessionToTurn.set(sid, resolved);
    this.pendingAsyncSessions.add(sid);
    return true;
  }

  getTurnIdForSession(sessionID: string): string | undefined {
    const sid = String(sessionID ?? "").trim();
    if (!sid) return undefined;
    return this.sessionToTurn.get(sid);
  }

  consumePendingTurnId(sessionID: string): string | undefined {
    const sid = String(sessionID ?? "").trim();
    if (!sid || !this.pendingAsyncSessions.has(sid)) return undefined;
    this.pendingAsyncSessions.delete(sid);
    return this.sessionToTurn.get(sid);
  }

  getLatestTurnId(): string | null {
    return this.latestTurnId;
  }

  get(turnId: string): TurnSnapshot | undefined {
    const id = this.resolveTurnId(turnId);
    return id ? this.snapshots.get(id) : undefined;
  }

  capture(turnId: string, rootDir: string, paths: string[], sessionID?: string): TurnSnapshot {
    const root = path.resolve(rootDir);
    const unique = new Map<string, string>();
    for (const p of paths ?? []) {
      if (typeof p !== "string" || p.trim().length === 0) continue;
      const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(root, p);
      unique.set(abs, relPathFor(root, abs));
    }
    const files: FileSnapshot[] = [];
    for (const [absPath, relPath] of unique) {
      let existed = false;
      let bytes: Buffer | null = null;
      let sha256: string | null = null;
      let lineCount = 0;
      let sizeBytes = 0;
      try {
        const stat = fs.statSync(absPath);
        if (stat.isFile()) {
          existed = true;
          bytes = fs.readFileSync(absPath);
          sha256 = sha256Hex(bytes);
          lineCount = splitFileLines(bytes.toString("utf8")).length;
          sizeBytes = bytes.length;
        }
      } catch {
        existed = false;
      }
      files.push({ absPath, relPath, existed, sha256, bytes, lineCount, sizeBytes });
    }
    const snapshot: TurnSnapshot = {
      turnId,
      sessionID,
      createdAt: Date.now(),
      rootDir: root,
      files,
    };
    this.snapshots.set(turnId, snapshot);
    this.latestTurnId = turnId;
    return snapshot;
  }

  verify(turnId?: string): SnapshotVerification {
    const id = this.resolveTurnId(turnId);
    const snapshot = id ? this.snapshots.get(id) : undefined;
    if (!snapshot) {
      const verification: SnapshotVerification = {
        turnId: id,
        turnFound: false,
        changedFiles: [],
        unchangedFiles: [],
        createdFiles: [],
        deletedFiles: [],
        linesAdded: 0,
        linesDeleted: 0,
        zeroFileMutation: false,
        massDeletionWarning: false,
        massDeletionReasons: [],
        files: [],
        receipt: `[RUNTIME_RECEIPT] turn=${id || "none"} snapshot_not_found`,
      };
      return verification;
    }

    const reports: FileChangeReport[] = [];
    const changedFiles: string[] = [];
    const unchangedFiles: string[] = [];
    const createdFiles: string[] = [];
    const deletedFiles: string[] = [];
    const massDeletionReasons: string[] = [];
    let linesAdded = 0;
    let linesDeleted = 0;

    for (const entry of snapshot.files) {
      let currentExists = false;
      let currentBytes: Buffer | null = null;
      let currentSha: string | null = null;
      try {
        const stat = fs.statSync(entry.absPath);
        if (stat.isFile()) {
          currentExists = true;
          currentBytes = fs.readFileSync(entry.absPath);
          currentSha = sha256Hex(currentBytes);
        }
      } catch {
        currentExists = false;
      }

      if (!entry.existed && !currentExists) {
        unchangedFiles.push(entry.relPath);
        reports.push({
          relPath: entry.relPath,
          status: "unchanged",
          sha256Before: entry.sha256,
          sha256After: null,
          linesAdded: 0,
          linesDeleted: 0,
        });
        continue;
      }
      if (!entry.existed && currentExists) {
        const newLines = splitFileLines((currentBytes ?? Buffer.alloc(0)).toString("utf8"));
        createdFiles.push(entry.relPath);
        linesAdded += newLines.length;
        reports.push({
          relPath: entry.relPath,
          status: "created",
          sha256Before: null,
          sha256After: currentSha,
          linesAdded: newLines.length,
          linesDeleted: 0,
        });
        continue;
      }
      if (entry.existed && !currentExists) {
        deletedFiles.push(entry.relPath);
        linesDeleted += entry.lineCount;
        reports.push({
          relPath: entry.relPath,
          status: "deleted",
          sha256Before: entry.sha256,
          sha256After: null,
          linesAdded: 0,
          linesDeleted: entry.lineCount,
        });
        if (entry.lineCount >= 2) {
          const ratio = entry.lineCount / Math.max(1, entry.lineCount);
          if (CONFIG_LIKE_EXT.test(entry.relPath) && ratio > 0.5) {
            massDeletionReasons.push(`${entry.relPath}: file deleted (${entry.lineCount} lines removed)`);
          } else if (entry.lineCount >= 10) {
            massDeletionReasons.push(`${entry.relPath}: file deleted (${entry.lineCount} lines removed)`);
          }
        }
        continue;
      }

      const prevBytes = entry.bytes ?? Buffer.alloc(0);
      const nextBytes = currentBytes ?? Buffer.alloc(0);
      if (prevBytes.equals(nextBytes)) {
        unchangedFiles.push(entry.relPath);
        reports.push({
          relPath: entry.relPath,
          status: "unchanged",
          sha256Before: entry.sha256,
          sha256After: currentSha,
          linesAdded: 0,
          linesDeleted: 0,
        });
        continue;
      }

      const oldLines = splitFileLines(prevBytes.toString("utf8"));
      const newLines = splitFileLines(nextBytes.toString("utf8"));
      const delta = computeLineDelta(oldLines, newLines);
      linesAdded += delta.added;
      linesDeleted += delta.deleted;
      changedFiles.push(entry.relPath);
      reports.push({
        relPath: entry.relPath,
        status: "modified",
        sha256Before: entry.sha256,
        sha256After: currentSha,
        linesAdded: delta.added,
        linesDeleted: delta.deleted,
      });
      if (oldLines.length >= 2 && delta.deleted > 0) {
        const ratio = delta.deleted / oldLines.length;
        if (CONFIG_LIKE_EXT.test(entry.relPath) && ratio > 0.5) {
          massDeletionReasons.push(
            `${entry.relPath}: ${delta.deleted}/${oldLines.length} lines deleted (${Math.round(ratio * 100)}% of config file)`,
          );
        } else if (oldLines.length >= 10 && ratio > 0.5) {
          massDeletionReasons.push(
            `${entry.relPath}: ${delta.deleted}/${oldLines.length} lines deleted (${Math.round(ratio * 100)}%)`,
          );
        }
      }
    }

    const netDeleted = linesDeleted - linesAdded;
    if (netDeleted >= 30) {
      massDeletionReasons.unshift(`net ${netDeleted} lines deleted across target files`);
    }

    const zeroFileMutation =
      changedFiles.length + createdFiles.length + deletedFiles.length === 0;
    const verification: SnapshotVerification = {
      turnId: snapshot.turnId,
      turnFound: true,
      changedFiles,
      unchangedFiles,
      createdFiles,
      deletedFiles,
      linesAdded,
      linesDeleted,
      zeroFileMutation,
      massDeletionWarning: massDeletionReasons.length > 0,
      massDeletionReasons: [...new Set(massDeletionReasons)],
      files: reports,
      receipt: "",
    };
    verification.receipt = formatRuntimeReceipt(verification);
    return verification;
  }

  rollback(turnId?: string): RollbackResult {
    const start = Date.now();
    const id = this.resolveTurnId(turnId);
    const snapshot = id ? this.snapshots.get(id) : undefined;
    if (!snapshot) {
      return { turnId: id, turnFound: false, restored: [], removed: [], durationMs: Date.now() - start };
    }
    const restored: string[] = [];
    const removed: string[] = [];
    for (const entry of snapshot.files) {
      if (entry.existed) {
        const bytes = entry.bytes ?? Buffer.alloc(0);
        const dir = path.dirname(entry.absPath);
        fs.mkdirSync(dir, { recursive: true });
        const tmp = path.join(
          dir,
          `.solo-rollback-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`,
        );
        try {
          fs.writeFileSync(tmp, bytes);
          try {
            const existing = fs.lstatSync(entry.absPath);
            if (existing.isDirectory()) {
              fs.rmSync(entry.absPath, { recursive: true, force: true });
            }
          } catch {
            // path does not currently exist
          }
          try {
            fs.renameSync(tmp, entry.absPath);
          } catch {
            try {
              fs.rmSync(entry.absPath, { recursive: true, force: true });
            } catch {
              // ignore
            }
            fs.renameSync(tmp, entry.absPath);
          }
        } finally {
          if (fs.existsSync(tmp)) {
            try {
              fs.rmSync(tmp, { force: true });
            } catch {
              // ignore
            }
          }
        }
        restored.push(entry.relPath);
      } else {
        try {
          if (fs.existsSync(entry.absPath)) {
            fs.rmSync(entry.absPath, { recursive: true, force: true });
            removed.push(entry.relPath);
            // Prune empty newly-created parent directories up to snapshot.rootDir
            let cur = path.dirname(entry.absPath);
            const root = path.resolve(snapshot.rootDir);
            while (cur !== root) {
              const rel = path.relative(root, cur);
              if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) break;
              try {
                if (fs.readdirSync(cur).length === 0) {
                  fs.rmdirSync(cur);
                  cur = path.dirname(cur);
                } else {
                  break;
                }
              } catch {
                break;
              }
            }
          }
        } catch {
          // ignore
        }
      }
    }
    return {
      turnId: snapshot.turnId,
      turnFound: true,
      restored,
      removed,
      durationMs: Date.now() - start,
    };
  }
}
