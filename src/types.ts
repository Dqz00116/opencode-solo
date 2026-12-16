export type OracleTier =
  | "T1_DIFF_TEST"
  | "T2_STATIC_CONTRACT"
  | "T3_RUNTIME_PROBE"
  | "T4_VISUAL_DIFF"
  | "T5_HUMAN_DIAGNOSTIC";

export type WorkloadRegime = "TEST_RICH" | "COMPILE_HEAVY" | "OPS_PIPELINE" | "RESEARCH_AUDIT";

export const ORACLE_TIERS: readonly OracleTier[] = [
  "T1_DIFF_TEST",
  "T2_STATIC_CONTRACT",
  "T3_RUNTIME_PROBE",
  "T4_VISUAL_DIFF",
  "T5_HUMAN_DIAGNOSTIC",
];

export const WORKLOAD_REGIMES: readonly WorkloadRegime[] = [
  "TEST_RICH",
  "COMPILE_HEAVY",
  "OPS_PIPELINE",
  "RESEARCH_AUDIT",
];

export interface ContextSliceRequest {
  path: string;
  start_line: number;
  end_line: number;
  note?: string;
}

export interface ContextSlice {
  path: string;
  start_line: number;
  end_line: number;
  text: string;
  numbered: string;
  sha256: string;
  fileSha256: string;
  totalLines: number;
  note?: string;
}

export interface EvidencePacket {
  id: string;
  sessionID: string;
  createdAt: number;
  oracleTier: OracleTier;
  regime: WorkloadRegime;
  summary: string;
  hypotheses: string[];
  slices: ContextSlice[];
  candidateChecks: string[];
}

export interface FileSnapshot {
  absPath: string;
  relPath: string;
  existed: boolean;
  sha256: string | null;
  bytes: Buffer | null;
  lineCount: number;
  sizeBytes: number;
}

export interface TurnSnapshot {
  turnId: string;
  sessionID?: string;
  createdAt: number;
  rootDir: string;
  files: FileSnapshot[];
}

export interface FileChangeReport {
  relPath: string;
  status: "unchanged" | "modified" | "created" | "deleted";
  sha256Before: string | null;
  sha256After: string | null;
  linesAdded: number;
  linesDeleted: number;
}

export interface SnapshotVerification {
  turnId: string;
  turnFound: boolean;
  changedFiles: string[];
  unchangedFiles: string[];
  createdFiles: string[];
  deletedFiles: string[];
  linesAdded: number;
  linesDeleted: number;
  zeroFileMutation: boolean;
  massDeletionWarning: boolean;
  massDeletionReasons: string[];
  files: FileChangeReport[];
  receipt: string;
}

export type SnapshotReceipt = SnapshotVerification;

export interface VerdictFinding {
  severity: "critical" | "major" | "minor";
  location?: string;
  detail: string;
}

export interface VerdictReport {
  sessionID: string;
  mode: "adversarial" | "semantic_contract" | "citation_audit";
  status: "PASS" | "FAIL" | "PARTIAL";
  findings: VerdictFinding[];
  commandsExecuted: string[];
  recordedAt: number;
}

export interface ModelRefLike {
  providerID: string;
  id?: string;
  modelID?: string;
  variant?: string;
}

export interface LocalSpilloverOptions {
  enabled?: boolean;
  healthUrl?: string;
  healthTimeoutMs?: number;
  healthTtlMs?: number;
  maxInflight?: number;
  maxContextMessages?: number;
  agents?: string[];
  localModel?: ModelRefLike;
  fallbackModel?: ModelRefLike;
  escalationModel?: ModelRefLike;
}

export interface SoloPluginOptions {
  tempDir?: string;
  maxPeeksPerTurn?: number;
  maxPeekLines?: number;
  localSpillover?: LocalSpilloverOptions;
}

export interface CheckFailureState {
  signature: string;
  consecutiveSameFailures: number;
  workerFailureCount: number;
  stalledGradient: boolean;
  shouldEscalateWorker: boolean;
}
