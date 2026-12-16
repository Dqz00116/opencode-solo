import type { LocalSpilloverOptions, ModelRefLike } from "./types";

export type ModelRoute =
  | "unchanged"
  | "local"
  | "spillover"
  | "spillover_context"
  | "failover_health"
  | "escalated";

export interface ModelResolveInput {
  sessionID: string;
  agent: string;
  model?: ModelRefLike;
  messageCount?: number;
  escalate?: boolean;
}

export interface ModelResolution {
  model: ModelRefLike;
  route: ModelRoute;
  reason: string;
}

function normalizeModel(model: ModelRefLike | undefined): ModelRefLike | undefined {
  if (!model) return undefined;
  const id = model.id ?? model.modelID ?? "";
  if (!model.providerID || !id) return undefined;
  const normalized: ModelRefLike = {
    providerID: model.providerID,
    id,
    modelID: id,
  };
  if (model.variant) normalized.variant = model.variant;
  return normalized;
}

function normalizeAgent(agent: string): string {
  const value = String(agent ?? "").trim().toLowerCase();
  const idx = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  return idx >= 0 ? value.slice(idx + 1) : value;
}

export class ModelSpilloverRouter {
  readonly enabled: boolean;
  readonly healthUrl?: string;
  readonly healthTimeoutMs: number;
  readonly healthTtlMs: number;
  readonly maxInflight: number;
  readonly maxContextMessages?: number;
  readonly agents: string[];
  readonly localModel?: ModelRefLike;
  readonly fallbackModel?: ModelRefLike;
  readonly escalationModel?: ModelRefLike;
  private readonly activeSessions = new Set<string>();
  private healthCache: { ok: boolean; checkedAt: number } | null = null;
  private healthInflight: Promise<boolean> | null = null;

  constructor(options?: LocalSpilloverOptions) {
    this.localModel = normalizeModel(options?.localModel);
    this.fallbackModel = normalizeModel(options?.fallbackModel);
    this.escalationModel = normalizeModel(options?.escalationModel);
    this.enabled = options?.enabled !== false && !!this.localModel && !!this.fallbackModel;
    this.healthUrl = options?.healthUrl;
    this.healthTimeoutMs = Math.max(1, options?.healthTimeoutMs ?? 150);
    this.healthTtlMs = Math.max(0, options?.healthTtlMs ?? 5000);
    this.maxInflight = Math.max(1, options?.maxInflight ?? 1);
    this.maxContextMessages = options?.maxContextMessages;
    this.agents = (options?.agents ?? ["recon", "worker"]).map(normalizeAgent);
  }

  get activeCount(): number {
    return this.activeSessions.size;
  }

  hasSlot(sessionID: string): boolean {
    return this.activeSessions.has(sessionID);
  }

  invalidateHealth(): void {
    this.healthCache = null;
  }

  async checkHealth(): Promise<boolean> {
    if (!this.healthUrl) return true;
    const now = Date.now();
    if (this.healthCache && now - this.healthCache.checkedAt < this.healthTtlMs) {
      return this.healthCache.ok;
    }
    if (this.healthInflight) return this.healthInflight;
    const url = this.healthUrl;
    const timeoutMs = this.healthTimeoutMs;
    const probe = (async () => {
      try {
        const response = await fetch(url, {
          method: "GET",
          signal: AbortSignal.timeout(timeoutMs),
        });
        return !!response && response.ok;
      } catch {
        return false;
      }
    })();
    this.healthInflight = probe;
    try {
      const ok = await probe;
      this.healthCache = { ok, checkedAt: Date.now() };
      return ok;
    } finally {
      this.healthInflight = null;
    }
  }

  async resolve(input: ModelResolveInput): Promise<ModelResolution> {
    const original = input.model ?? { providerID: "", id: "" };
    if (!this.enabled) {
      return { model: original, route: "unchanged", reason: "spillover disabled or models not configured" };
    }
    const agent = normalizeAgent(input.agent);
    if (!this.agents.includes(agent)) {
      return { model: original, route: "unchanged", reason: `agent ${agent || "unknown"} not eligible for local spillover` };
    }
    if (this.maxContextMessages !== undefined && (input.messageCount ?? 0) > this.maxContextMessages) {
      return {
        model: this.fallbackModel!,
        route: "spillover_context",
        reason: `context depth ${input.messageCount ?? 0} exceeds ${this.maxContextMessages}; spilling to cloud`,
      };
    }
    if (agent === "worker" && input.escalate && this.escalationModel) {
      return {
        model: this.escalationModel,
        route: "escalated",
        reason: "worker escalated to strong model after >=2 failed attempts",
      };
    }
    const healthy = await this.checkHealth();
    if (!healthy) {
      return {
        model: this.fallbackModel!,
        route: "failover_health",
        reason: `local model health probe failed or timed out (${this.healthUrl ?? "unknown"})`,
      };
    }
    const sessionID = String(input.sessionID ?? "");
    if (sessionID && this.activeSessions.has(sessionID)) {
      return {
        model: this.localModel!,
        route: "local",
        reason: "reusing active local GPU slot for existing session",
      };
    }
    if (this.activeSessions.size >= this.maxInflight) {
      return {
        model: this.fallbackModel!,
        route: "spillover",
        reason: `local GPU maxInflight=${this.maxInflight} reached; immediate cloud spillover (no queueing)`,
      };
    }
    if (sessionID) this.activeSessions.add(sessionID);
    return {
      model: this.localModel!,
      route: "local",
      reason: "healthy local GPU slot acquired",
    };
  }

  release(sessionID: string): boolean {
    return this.activeSessions.delete(String(sessionID ?? ""));
  }

  reset(): void {
    this.activeSessions.clear();
    this.healthCache = null;
    this.healthInflight = null;
  }
}
