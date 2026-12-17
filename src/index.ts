import * as path from "node:path";
import { Plugin } from "@opencode/plugin";
import {
  MUTATION_TOOLS, detectIrreversibleShell, diffSnapshots, extractMutationPaths,
  formatDiskReceipt, isBinaryAssetPath, isCanonicalWithinDir, resolveCanonicalPath,
  resolveProjectPath, resolveTempDir, sanitizeJsonMetadata, snapshotWorkspace, type DiskReceipt,
} from "./guards";

export const PLUGIN_ID = "opencode-solo";

const receipts = new Map<string, DiskReceipt>();
export const getDiskReceipt = (sessionID: string): DiskReceipt | undefined => receipts.get(sessionID);

const asObj = (v: unknown): Record<string, any> => (v && typeof v === "object" ? (v as Record<string, any>) : {});
const agentName = (v: unknown): string => path.basename(String(v ?? "").trim().toLowerCase());
const targetOf = (input: Record<string, any>): string =>
  agentName(input.agent ?? input.subagent ?? input.agentID ?? input.agentId ?? input.subagent_type);

function resultText(result: unknown): string {
  const res = asObj(result);
  const content = typeof res.content === "string"
    ? res.content
    : Array.isArray(res.content)
      ? res.content.map((p: any) => (p && typeof p === "object" && "text" in p ? String(p.text ?? "") : "")).join("\n")
      : "";
  return `${content}\n${typeof res.output === "string" ? res.output : ""}`;
}

function extractChildSessionId(result: unknown): string | undefined {
  const md = asObj(asObj(result).metadata);
  for (const val of [md.sessionID, md.childSessionID, md.sessionId, md.childSessionId]) {
    if (typeof val === "string" && val.trim() && val.trim().toLowerCase() !== "ses") return val.trim();
  }
  const matches = [...resultText(result).matchAll(/\bses_[A-Za-z0-9_-]+\b/g)];
  return matches.at(-1)?.[0];
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const opts = asObj(ctx.options), loc = asObj(ctx.location);
    const projectDir = path.resolve(typeof loc.directory === "string" && loc.directory ? loc.directory : process.cwd());
    const tempDir = resolveTempDir(typeof opts.tempDir === "string" ? opts.tempDir : undefined);
    const childrenByParent = new Map<string, Set<string>>();
    const pendingByCall = new Map<string, Map<string, string>>();
    const pendingByChild = new Map<string, Map<string, string>>();
    const ownedReceipts = new Set<string>();
    const approvedCalls = new Set<string>();
    const approvedAliases = new Map<string, string>();
    const pendingNonces = new Map<string, string>();
    let nonceSeq = 0;
    const regs: Array<{ dispose?: () => Promise<void> | void }> = [];
    const track = (r: any) => { if (r && typeof r.dispose === "function") regs.push(r); };

    const requireConfirmation = async (ev: Record<string, any>, action: string, resources: string[]) => {
      if (typeof ctx.permission?.assert !== "function") return;
      const callId = String(ev.id ?? "");
      const nonce = `${callId}:${Date.now()}:${++nonceSeq}`;
      pendingNonces.set(nonce, "");
      try {
        await ctx.permission.assert({
          sessionID: ev.sessionID,
          ...(ev.agent ? { agent: ev.agent } : {}),
          action,
          resources,
          metadata: { required: true, soloNonce: nonce },
          ...(ev.messageID && callId ? { source: { type: "tool" as const, messageID: String(ev.messageID), id: callId } } : {}),
        });
        const observedSourceId = pendingNonces.get(nonce);
        if (callId) approvedCalls.add(callId);
        if (observedSourceId) {
          approvedCalls.add(observedSourceId);
          if (callId && observedSourceId !== callId) approvedAliases.set(callId, observedSourceId);
        }
      } finally {
        pendingNonces.delete(nonce);
      }
    };

    track(await ctx.permission.hook("evaluate", async (event) => {
      const ev = event as any;
      const agent = agentName(ev.agent);
      const action = String(ev.action ?? "").toLowerCase();
      const resources: string[] = Array.isArray(ev.resources) ? ev.resources.map(String) : [];

      if (agent === "explore" && MUTATION_TOOLS.has(action)) {
        ev.effect = "deny";
        ev.message = "explore is read-only; file mutations are denied.";
        return;
      }
      if (agent === "verify" && MUTATION_TOOLS.has(action)) {
        if (!resources.length || resources.some((r) => !isCanonicalWithinDir(resolveProjectPath(projectDir, r), tempDir))) {
          ev.effect = "deny";
          ev.message = `verify may only write temporary files under ${tempDir}.`;
          return;
        }
      }
      if (ev.effect === "deny") return;
      const soloNonce = typeof asObj(ev.metadata).soloNonce === "string" ? String(ev.metadata.soloNonce) : "";
      const sourceId = typeof ev.source?.id === "string" ? ev.source.id : "";
      if (soloNonce) {
        if (pendingNonces.has(soloNonce) && sourceId) pendingNonces.set(soloNonce, sourceId);
      } else if (sourceId && approvedCalls.has(sourceId)) {
        return;
      }
      if (action === "shell" || action === "bash") {
        const hit = resources.map(detectIrreversibleShell).find(Boolean) ?? (resources.length > 1 ? detectIrreversibleShell(resources.join(" ")) : null);
        if (hit) { ev.effect = "ask"; ev.message = `Confirm irreversible shell action: ${hit}`; }
      } else if (MUTATION_TOOLS.has(action)) {
        const hit = resources.find((r) => isBinaryAssetPath(r) || isBinaryAssetPath(resolveCanonicalPath(resolveProjectPath(projectDir, r))));
        if (hit) { ev.effect = "ask"; ev.message = `Confirm binary asset mutation: ${hit}`; }
      }
    }));

    track(await ctx.tool.hook("execute.before", async (event) => {
      const ev = event as any;
      const tool = String(ev.tool ?? "").toLowerCase();
      const input = asObj(ev.input);
      const agent = agentName(ev.agent);

      if (tool === "subagent") {
        if (typeof input.sessionID === "string" && !childrenByParent.get(String(ev.sessionID ?? ""))?.has(input.sessionID.trim())) {
          delete input.sessionID;
          ev.input = input;
        }
        if (targetOf(input) === "editor" && ev.id) pendingByCall.set(String(ev.id), snapshotWorkspace(projectDir));
        return;
      }
      if (MUTATION_TOOLS.has(tool)) {
        if (agent === "explore") throw new Error(`explore is read-only and cannot invoke ${tool}.`);
        const targets = extractMutationPaths(tool, input, projectDir);
        if (agent === "verify") {
          if (!targets.length || targets.some((t) => !isCanonicalWithinDir(t, tempDir))) {
            throw new Error(`verify may only write temporary files under ${tempDir}.`);
          }
        }
        const binaryHits = [...new Set(targets.filter((t) => isBinaryAssetPath(t) || isBinaryAssetPath(resolveCanonicalPath(t))))];
        if (binaryHits.length) await requireConfirmation(ev, tool, binaryHits);
      } else if (tool === "shell" || tool === "bash") {
        const command = typeof input.command === "string" ? input.command : typeof input.cmd === "string" ? input.cmd : "";
        if (command && detectIrreversibleShell(command)) await requireConfirmation(ev, "shell", [command]);
      }
    }));

    track(await ctx.tool.hook("execute.after", async (event) => {
      const ev = event as any;
      const callId = String(ev.id ?? "");
      if (callId) {
        approvedCalls.delete(callId);
        const alias = approvedAliases.get(callId);
        if (alias) {
          approvedCalls.delete(alias);
          approvedAliases.delete(callId);
        }
      }
      if (ev.status !== "completed" || String(ev.tool ?? "").toLowerCase() !== "subagent") return;
      const input = asObj(ev.input), sessionID = String(ev.sessionID ?? ""), childID = extractChildSessionId(ev.result);
      if (childID) {
        const set = childrenByParent.get(sessionID) ?? new Set<string>();
        set.add(childID);
        childrenByParent.set(sessionID, set);
      }
      if (targetOf(input) !== "editor") return;
      const before = pendingByCall.get(String(ev.id ?? ""));
      pendingByCall.delete(String(ev.id ?? ""));
      if (!before) return;
      if (/working in the background\s*\(sessionID:/i.test(resultText(ev.result))) {
        if (childID) pendingByChild.set(childID, before);
        return;
      }
      const diff = diffSnapshots(before, snapshotWorkspace(projectDir));
      if (childID) { receipts.set(childID, diff); ownedReceipts.add(childID); }
      const text = formatDiskReceipt(diff), prev = asObj(ev.result);
      const content = typeof prev.content === "string" ? (prev.content ? `${prev.content}\n\n${text}` : text)
        : Array.isArray(prev.content) ? [...prev.content, { type: "text", text }] : text;
      ev.result = { ...prev, content, metadata: sanitizeJsonMetadata({ ...asObj(prev.metadata), diskReceipt: diff }) };
    }));

    track(await ctx.session.hook("experimental.idle", async (event) => {
      const sessionID = String(asObj(event).sessionID ?? ""), before = pendingByChild.get(sessionID);
      if (!before) return;
      pendingByChild.delete(sessionID);
      receipts.set(sessionID, diffSnapshots(before, snapshotWorkspace(projectDir)));
      ownedReceipts.add(sessionID);
    }));

    let disposed = false;
    return async () => {
      if (disposed) return;
      disposed = true;
      approvedCalls.clear();
      approvedAliases.clear();
      pendingNonces.clear();
      for (const id of ownedReceipts) receipts.delete(id);
      ownedReceipts.clear();
      for (const r of regs.reverse()) try { await r.dispose?.(); } catch { /* ignore */ }
    };
  },
});

export * from "./guards";
