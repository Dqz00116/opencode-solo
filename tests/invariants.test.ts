import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const AGENT_DIR = path.join(ROOT, "agent");
const EXPECTED_AGENTS = ["editor", "explore", "solo", "verify"];
const RETIRED_AGENTS = ["recon", "worker", "auditor", "reviewer", "general", "observer", "research", "scout"];
const DEPRECATED_V1_KEYS = ["permission", "tools", "prompt", "temperature", "maxSteps"];
const ALLOWED_FRONTMATTER_KEYS = new Set(["description", "mode", "permissions"]);
const FORBIDDEN_TOKENS = [
  "T1_DIFF_TEST",
  "T2_STATIC_CONTRACT",
  "T3_RUNTIME_PROBE",
  "T4_VISUAL_DIFF",
  "T5_HUMAN_DIAGNOSTIC",
  "L0",
  "L1",
  "L2",
  "L3",
  "<=80",
  "<=3",
  "<=5",
  "80 lines",
  "50 lines",
  "5 rounds",
  "28 steps",
  "36 steps",
  "24 steps",
  "v2-legacy",
];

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
  if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'"))) {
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
  const keys: string[] = [];
  const values: Record<string, string> = {};
  const permissions: PermissionRule[] = [];
  let current: Partial<PermissionRule> | null = null;
  const push = () => {
    if (current) {
      permissions.push(current as PermissionRule);
      current = null;
    }
  };
  for (const line of fm.split("\n")) {
    if (!line.trim()) continue;
    if (/^\s+-\s+action:/.test(line)) {
      push();
      current = { action: unquote(line.replace(/^\s+-\s+action:\s*/, "")) };
      continue;
    }
    const nested = /^\s+([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (nested) {
      if (!current) throw new Error(`${filePath}: nested key without permission rule: ${line}`);
      const [, k, v] = nested;
      if (k === "action" || k === "resource") current[k] = unquote(v!);
      else if (k === "effect") current.effect = unquote(v!) as PermissionRule["effect"];
      else throw new Error(`${filePath}: unknown permission key ${k}`);
      continue;
    }
    push();
    const top = /^([A-Za-z_][A-Za-z0-9_-]*):\s*(.*)$/.exec(line);
    if (!top) throw new Error(`${filePath}: unparseable frontmatter line: ${line}`);
    keys.push(top[1]!);
    values[top[1]!] = unquote(top[2]!);
  }
  push();
  return { raw, keys, values, permissions, body };
}

function parseJsonc(text: string): any {
  let out = "", inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; out += ch; continue; }
    if (ch === "/" && text[i + 1] === "/") { while (i < text.length && text[i] !== "\n") i++; out += "\n"; continue; }
    if (ch === "/" && text[i + 1] === "*") { i += 2; while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++; i++; continue; }
    out += ch;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

describe("Solo 3.0 topology & zero-magic-number invariants", () => {
  test("exactly 4 distilled agents exist and all retired agents are absent", () => {
    const files = fs.readdirSync(AGENT_DIR).filter((f) => f.endsWith(".md")).map((f) => f.replace(/\.md$/, "")).sort();
    expect(files).toEqual(EXPECTED_AGENTS);
    for (const retired of RETIRED_AGENTS) {
      expect(fs.existsSync(path.join(AGENT_DIR, `${retired}.md`))).toBe(false);
    }
  });

  test("all agents use native V2 frontmatter with zero V1 keys and zero steps magic numbers", () => {
    for (const name of EXPECTED_AGENTS) {
      const fm = parseFrontmatter(path.join(AGENT_DIR, `${name}.md`));
      for (const deprecated of DEPRECATED_V1_KEYS) expect(fm.keys).not.toContain(deprecated);
      expect(fm.keys).not.toContain("steps");
      for (const key of fm.keys) expect(ALLOWED_FRONTMATTER_KEYS.has(key)).toBe(true);
      expect(fm.values.description?.length ?? 0).toBeGreaterThan(10);
      expect(fm.values.mode).toBe(name === "solo" ? "primary" : "subagent");
      expect(fm.body.length).toBeGreaterThan(100);
      expect(fm.permissions.length).toBeGreaterThan(0);
      for (const rule of fm.permissions) {
        expect(Object.keys(rule).sort()).toEqual(["action", "effect", "resource"]);
        expect(["allow", "deny", "ask"]).toContain(rule.effect);
      }
    }
  });

  test("zero-trust permission boundaries are encoded accurately in frontmatter", () => {
    const solo = parseFrontmatter(path.join(AGENT_DIR, "solo.md"));
    const explore = parseFrontmatter(path.join(AGENT_DIR, "explore.md"));
    const editor = parseFrontmatter(path.join(AGENT_DIR, "editor.md"));
    const verify = parseFrontmatter(path.join(AGENT_DIR, "verify.md"));

    const has = (fm: AgentFrontmatter, action: string, resource: string, effect: string) =>
      fm.permissions.some((r) => r.action === action && r.resource === resource && r.effect === effect);

    for (const fm of [solo, explore, editor, verify]) {
      expect(fm.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" });
    }

    // solo: primary controller, subagents only for explore/editor/verify, visual read only
    expect(has(solo, "subagent", "explore", "allow")).toBe(true);
    expect(has(solo, "subagent", "editor", "allow")).toBe(true);
    expect(has(solo, "subagent", "verify", "allow")).toBe(true);
    expect(has(solo, "shell", "*", "allow")).toBe(true);
    expect(has(solo, "execute", "*", "allow")).toBe(true);
    expect(has(solo, "question", "*", "allow")).toBe(true);
    expect(has(solo, "skill", "*", "allow")).toBe(true);
    expect(has(solo, "external_directory", "*", "allow")).toBe(true);
    expect(has(solo, "read", "*", "allow")).toBe(false);
    expect(has(solo, "edit", "*", "allow")).toBe(false);
    for (const ext of ["*.png", "*.jpg", "*.jpeg", "*.gif", "*.webp", "*.pdf", "*.svg"]) {
      expect(has(solo, "read", ext, "allow")).toBe(true);
    }
    expect(has(solo, "read", "*.env", "deny")).toBe(true);
    expect(has(solo, "read", "*.env.*", "deny")).toBe(true);

    // explore: read-only, no edit or subagent allow
    expect(has(explore, "edit", "*", "allow")).toBe(false);
    expect(has(explore, "subagent", "*", "allow")).toBe(false);
    expect(has(explore, "read", "*", "allow")).toBe(true);
    expect(has(explore, "lsp", "*", "allow")).toBe(true);
    expect(has(explore, "webfetch", "*", "allow")).toBe(true);
    expect(has(explore, "websearch", "*", "allow")).toBe(true);

    // editor: edit/write/patch allowed, .env read/edit denied, .env.example allowed
    expect(has(editor, "edit", "*", "allow")).toBe(true);
    expect(has(editor, "write", "*", "allow")).toBe(true);
    expect(has(editor, "patch", "*", "allow")).toBe(true);
    expect(has(editor, "edit", "*.env", "deny")).toBe(true);
    expect(has(editor, "edit", "*.env.*", "deny")).toBe(true);
    expect(has(editor, "edit", "*.env.example", "allow")).toBe(true);

    // verify: no edit:*, edit strictly under /tmp/opencode
    expect(has(verify, "edit", "*", "allow")).toBe(false);
    expect(has(verify, "edit", "/tmp/opencode/*", "allow")).toBe(true);
    expect(has(verify, "edit", "/tmp/opencode/**", "allow")).toBe(true);
    expect(has(verify, "shell", "*", "allow")).toBe(true);

    // Last-match-wins .env protection on explore/editor/verify
    for (const fm of [explore, editor, verify]) {
      const readAll = fm.permissions.findIndex((r) => r.action === "read" && r.resource === "*" && r.effect === "allow");
      const envDeny = fm.permissions.findIndex((r) => r.action === "read" && r.resource === "*.env" && r.effect === "deny");
      const envGlobDeny = fm.permissions.findIndex((r) => r.action === "read" && r.resource === "*.env.*" && r.effect === "deny");
      const exampleAllow = fm.permissions.findIndex((r) => r.action === "read" && r.resource === "*.env.example" && r.effect === "allow");
      expect(readAll).toBeGreaterThan(0);
      expect(envDeny).toBeGreaterThan(readAll);
      expect(envGlobDeny).toBeGreaterThan(readAll);
      expect(exampleAllow).toBeGreaterThan(envGlobDeny);
    }
  });

  test("zero solo_* custom tools and zero magic/bureaucratic tokens in agent/*.md and README*.md", () => {
    const docs = [
      ...EXPECTED_AGENTS.map((a) => ({ name: `agent/${a}.md`, text: fs.readFileSync(path.join(AGENT_DIR, `${a}.md`), "utf8") })),
      { name: "README.md", text: fs.readFileSync(path.join(ROOT, "README.md"), "utf8") },
      { name: "README.zh-CN.md", text: fs.readFileSync(path.join(ROOT, "README.zh-CN.md"), "utf8") },
    ];
    for (const { name, text } of docs) {
      expect(text, `${name} must not reference solo_* custom tools`).not.toMatch(/\bsolo_[a-z]+\b/);
      for (const token of FORBIDDEN_TOKENS) {
        expect(text, `${name} must not contain "${token}"`).not.toContain(token);
      }
    }
  });

  test("opencode.jsonc.example, package.json, and READMEs are consistent", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
    expect(pkg.name).toBe("opencode-solo");
    expect(String(pkg.version).startsWith("3.0.0-preview")).toBe(true);
    expect(pkg.exports?.["."]).toBe("./src/index.ts");
    expect(fs.existsSync(path.join(ROOT, pkg.exports["."]))).toBe(true);

    const cfg = parseJsonc(fs.readFileSync(path.join(ROOT, "opencode.jsonc.example"), "utf8"));
    expect(cfg.default_agent).toBe("solo");
    expect(Object.keys(cfg.agents).sort()).toEqual(EXPECTED_AGENTS);
    expect(Array.isArray(cfg.plugins) && cfg.plugins.length > 0).toBe(true);

    for (const file of ["README.md", "README.zh-CN.md"]) {
      const doc = fs.readFileSync(path.join(ROOT, file), "utf8");
      expect(doc).toContain("3.0.0-preview");
      expect(doc).toContain("https://github.com/Dqz00116/opencode-solo/releases");
      expect(doc).toContain("```mermaid");
      expect(doc).toContain("flowchart LR");
    }
  });
});
