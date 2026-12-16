import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const AGENT_DIR = path.join(ROOT, "agent");
const EXPECTED_AGENTS = ["auditor", "recon", "solo", "worker"];
const RETIRED_AGENTS = [
  "explore",
  "editor",
  "verify",
  "reviewer",
  "general",
  "observer",
  "research",
  "survey",
  "scout",
  "critic",
  "writer",
];
const DEPRECATED_V1_KEYS = ["permission", "tools", "prompt", "temperature", "maxSteps"];
const ALLOWED_FRONTMATTER_KEYS = new Set([
  "description",
  "mode",
  "model",
  "steps",
  "permissions",
  "hidden",
  "color",
  "disabled",
  "request",
]);

interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

interface AgentFrontmatter {
  raw: string;
  keys: string[];
  values: Record<string, string>;
  permissions: PermissionRule[];
  body: string;
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && ((v[0] === '"' && v[v.length - 1] === '"') || (v[0] === "'" && v[v.length - 1] === "'"))) {
    return v.slice(1, -1);
  }
  return v;
}

function parseFrontmatter(filePath: string): AgentFrontmatter {
  const raw = fs.readFileSync(filePath, "utf8");
  if (!raw.startsWith("---\n")) throw new Error(`${filePath}: missing opening frontmatter delimiter`);
  const endIdx = raw.indexOf("\n---", 4);
  if (endIdx < 0) throw new Error(`${filePath}: missing closing frontmatter delimiter`);
  const fm = raw.slice(4, endIdx);
  const body = raw.slice(endIdx + 4).trim();
  const lines = fm.split("\n");
  const keys: string[] = [];
  const values: Record<string, string> = {};
  const permissions: PermissionRule[] = [];
  let currentRule: Partial<PermissionRule> | null = null;

  const pushRule = () => {
    if (currentRule) {
      permissions.push(currentRule as PermissionRule);
      currentRule = null;
    }
  };

  for (const line of lines) {
    if (line.trim() === "") continue;
    if (/^\s+-\s+action:/.test(line)) {
      pushRule();
      currentRule = { action: unquote(line.replace(/^\s+-\s+action:\s*/, "")) };
      continue;
    }
    if (/^\s+-\s+/.test(line)) {
      throw new Error(`${filePath}: unexpected permission item line: ${line}`);
    }
    const nested = /^\s+([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (nested) {
      if (!currentRule) throw new Error(`${filePath}: nested key without permission rule: ${line}`);
      const [, key, value] = nested;
      if (key === "action" || key === "resource") currentRule[key] = unquote(value!);
      else if (key === "effect") currentRule.effect = unquote(value!) as PermissionRule["effect"];
      else throw new Error(`${filePath}: unknown permission rule key ${key}`);
      continue;
    }
    pushRule();
    const top = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!top) throw new Error(`${filePath}: unparseable frontmatter line: ${line}`);
    keys.push(top[1]!);
    values[top[1]!] = unquote(top[2]!);
  }
  pushRule();

  return { raw, keys, values, permissions, body };
}

function parseJsonc(text: string): any {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i++;
      continue;
    }
    out += ch;
  }
  const withoutTrailingCommas = out.replace(/,(\s*[}\]])/g, "$1");
  return JSON.parse(withoutTrailingCommas);
}

describe("Solo v3 topology invariants", () => {
  test("exactly 4 agent markdown files exist and all retired v1/v2 agents are absent", () => {
    const files = fs
      .readdirSync(AGENT_DIR)
      .filter((f) => f.endsWith(".md"))
      .map((f) => f.replace(/\.md$/, ""))
      .sort();
    expect(files).toEqual(EXPECTED_AGENTS);
    for (const retired of RETIRED_AGENTS) {
      expect(fs.existsSync(path.join(AGENT_DIR, `${retired}.md`))).toBe(false);
    }
  });

  test("all agents use native OpenCode V2 frontmatter with valid permissions arrays and no V1 keys", () => {
    for (const name of EXPECTED_AGENTS) {
      const fm = parseFrontmatter(path.join(AGENT_DIR, `${name}.md`));
      for (const deprecated of DEPRECATED_V1_KEYS) {
        expect(fm.keys).not.toContain(deprecated);
      }
      for (const key of fm.keys) {
        expect(ALLOWED_FRONTMATTER_KEYS.has(key)).toBe(true);
      }
      expect(fm.values.description?.length ?? 0).toBeGreaterThan(10);
      expect(fm.body.length).toBeGreaterThan(100);
      if (name === "solo") {
        expect(fm.values.mode).toBe("primary");
      } else {
        expect(fm.values.mode).toBe("subagent");
        const steps = Number(fm.values.steps);
        expect(Number.isInteger(steps)).toBe(true);
        expect(steps).toBeGreaterThan(0);
      }
      expect(fm.permissions.length).toBeGreaterThan(0);
      for (const rule of fm.permissions) {
        expect(typeof rule.action).toBe("string");
        expect(rule.action.length).toBeGreaterThan(0);
        expect(typeof rule.resource).toBe("string");
        expect(rule.resource.length).toBeGreaterThan(0);
        expect(["allow", "deny", "ask"]).toContain(rule.effect);
        expect(Object.keys(rule).sort()).toEqual(["action", "effect", "resource"]);
      }
    }
  });

  test("mechanical permission boundaries are encoded in frontmatter", () => {
    const solo = parseFrontmatter(path.join(AGENT_DIR, "solo.md"));
    const recon = parseFrontmatter(path.join(AGENT_DIR, "recon.md"));
    const worker = parseFrontmatter(path.join(AGENT_DIR, "worker.md"));
    const auditor = parseFrontmatter(path.join(AGENT_DIR, "auditor.md"));

    const hasRule = (fm: AgentFrontmatter, action: string, resource: string, effect: string) =>
      fm.permissions.some((r) => r.action === action && r.resource === resource && r.effect === effect);

    // Zero-trust V2 base: every agent begins with */* deny
    for (const fm of [solo, recon, worker, auditor]) {
      expect(fm.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    }

    // solo: no edit, no shell, no read:*, only visual extensions, only its solo_* tools
    expect(hasRule(solo, "edit", "*", "deny")).toBe(true);
    expect(hasRule(solo, "shell", "*", "deny")).toBe(true);
    expect(hasRule(solo, "read", "*", "allow")).toBe(false);
    expect(hasRule(solo, "read", "*.png", "allow")).toBe(true);
    expect(hasRule(solo, "read", "*.pdf", "allow")).toBe(true);
    expect(hasRule(solo, "read", "*.env", "deny")).toBe(true);
    expect(hasRule(solo, "read", "*.env.*", "deny")).toBe(true);
    expect(hasRule(solo, "subagent", "recon", "allow")).toBe(true);
    expect(hasRule(solo, "subagent", "worker", "allow")).toBe(true);
    expect(hasRule(solo, "subagent", "auditor", "allow")).toBe(true);
    expect(hasRule(solo, "solo_peek", "*", "allow")).toBe(true);
    expect(hasRule(solo, "solo_check", "*", "allow")).toBe(true);
    expect(hasRule(solo, "solo_snapshot", "*", "allow")).toBe(true);
    expect(hasRule(solo, "solo_status", "*", "allow")).toBe(true);
    expect(hasRule(solo, "solo_evidence", "*", "allow")).toBe(false);
    expect(hasRule(solo, "solo_verdict", "*", "allow")).toBe(false);

    // recon: read-only, solo_evidence allowed, solo_verdict/solo_snapshot denied
    expect(hasRule(recon, "edit", "*", "deny")).toBe(true);
    expect(hasRule(recon, "subagent", "*", "deny")).toBe(true);
    expect(hasRule(recon, "solo_evidence", "*", "allow")).toBe(true);
    expect(hasRule(recon, "solo_verdict", "*", "allow")).toBe(false);
    expect(hasRule(recon, "solo_snapshot", "*", "allow")).toBe(false);

    // worker: edit allowed, subagent denied, solo_snapshot allowed, solo_verdict/solo_evidence denied
    expect(hasRule(worker, "edit", "*", "allow")).toBe(true);
    expect(hasRule(worker, "subagent", "*", "deny")).toBe(true);
    expect(hasRule(worker, "solo_snapshot", "*", "allow")).toBe(true);
    expect(hasRule(worker, "solo_verdict", "*", "allow")).toBe(false);
    expect(hasRule(worker, "solo_evidence", "*", "allow")).toBe(false);

    // auditor: NO edit:*, edit ONLY under /tmp/opencode, solo_verdict allowed
    expect(hasRule(auditor, "edit", "*", "allow")).toBe(false);
    expect(hasRule(auditor, "edit", "/tmp/opencode/*", "allow")).toBe(true);
    expect(hasRule(auditor, "edit", "/tmp/opencode/**", "allow")).toBe(true);
    expect(hasRule(auditor, "shell", "*", "allow")).toBe(true);
    expect(hasRule(auditor, "subagent", "*", "deny")).toBe(true);
    expect(hasRule(auditor, "solo_verdict", "*", "allow")).toBe(true);
    expect(hasRule(auditor, "solo_evidence", "*", "allow")).toBe(false);
    expect(hasRule(auditor, "solo_snapshot", "*", "allow")).toBe(false);

    // Last-match-wins: .env read deny must appear AFTER read:* allow on recon/worker/auditor
    for (const fm of [recon, worker, auditor]) {
      const readAllIdx = fm.permissions.findIndex(
        (r) => r.action === "read" && r.resource === "*" && r.effect === "allow",
      );
      const envDenyIdx = fm.permissions.findIndex(
        (r) => r.action === "read" && r.resource === "*.env" && r.effect === "deny",
      );
      const envGlobDenyIdx = fm.permissions.findIndex(
        (r) => r.action === "read" && r.resource === "*.env.*" && r.effect === "deny",
      );
      expect(readAllIdx).toBeGreaterThan(0);
      expect(envDenyIdx).toBeGreaterThan(readAllIdx);
      expect(envGlobDenyIdx).toBeGreaterThan(readAllIdx);
    }
  });

  test("package.json declares valid exports and scripts for v3.0.0-preview", () => {
    const pkgPath = path.join(ROOT, "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    expect(pkg.name).toBe("opencode-solo");
    expect(String(pkg.version).startsWith("3.0.0-preview")).toBe(true);
    expect(pkg.type).toBe("module");
    expect(pkg.exports?.["."]).toBe("./src/index.ts");
    expect(fs.existsSync(path.join(ROOT, pkg.exports["."]))).toBe(true);
    expect(pkg.scripts?.test).toBe("bun test");
    expect(String(pkg.scripts?.typecheck)).toContain("tsc");
    expect(pkg.dependencies?.["@opencode/plugin"]).toBeDefined();
  });

  test("opencode.jsonc.example is valid JSONC with only v3 agents and plugin entry", () => {
    const raw = fs.readFileSync(path.join(ROOT, "opencode.jsonc.example"), "utf8");
    const config = parseJsonc(raw);
    expect(config.default_agent).toBe("solo");
    expect(Object.keys(config.agents).sort()).toEqual(EXPECTED_AGENTS);
    for (const agent of EXPECTED_AGENTS) {
      expect(typeof config.agents[agent].model).toBe("string");
      if (agent !== "solo") {
        expect(fs.existsSync(path.join(AGENT_DIR, `${agent}.md`))).toBe(true);
      }
    }
    expect(Array.isArray(config.plugins)).toBe(true);
    expect(config.plugins.length).toBeGreaterThan(0);
    const pluginEntry = config.plugins[0];
    const pkgName = typeof pluginEntry === "string" ? pluginEntry : pluginEntry?.package;
    expect(String(pkgName)).toContain("opencode-solo");
  });

  test("READMEs document v3 preview and releases rollback path", () => {
    const en = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
    const zh = fs.readFileSync(path.join(ROOT, "README.zh-CN.md"), "utf8");
    for (const doc of [en, zh]) {
      expect(doc).toContain("3.0.0-preview");
      expect(doc).toContain("https://github.com/Dqz00116/opencode-solo/releases");
      expect(doc).not.toContain("v2-legacy");
      expect(doc).toContain("solo_peek");
      expect(doc).toContain("solo_check");
      expect(doc).toContain("solo_snapshot");
      expect(doc).toContain("solo_evidence");
      expect(doc).toContain("solo_verdict");
      expect(doc).toContain("solo_status");
    }
  });
});
