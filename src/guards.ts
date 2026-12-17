import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface DiskReceipt {
  modified: string[];
  added: string[];
  deleted: string[];
}

export const MUTATION_TOOLS = new Set(["edit", "write", "patch", "apply_patch", "multiedit"]);
const IGNORED_DIRS = new Set([".git", "node_modules", ".svn"]);
const GIT_VAL_FLAGS = new Set(["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--exec-path"]);
const SVN_VAL_FLAGS = new Set(["--config-dir", "--config-option", "--username", "--password", "--targets", "-r", "--revision", "-m", "--message", "-F", "--file", "--depth", "--changelist"]);
const ASSET_WRITE_CMDS = new Set(["rm", "unlink", "mv", "cp", "dd", "truncate", "tee", "del", "erase", "remove-item", "move-item", "set-content", "out-file"]);
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

export function resolveTempDir(custom?: string): string {
  if (custom || process.env.SOLO_TEMP_DIR) return path.resolve(custom ?? process.env.SOLO_TEMP_DIR!);
  const base = path.resolve(os.tmpdir());
  return path.basename(base).toLowerCase() === "opencode" ? base : path.join(base, "opencode");
}

export function resolveProjectPath(projectDir: string, raw: string): string {
  const expanded = raw === "~" ? os.homedir() : raw.startsWith("~/") || raw.startsWith("~\\") ? path.join(os.homedir(), raw.slice(2)) : raw;
  return path.resolve(projectDir, expanded);
}

export function isWithinDir(parentDir: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidate));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function resolveCanonicalPath(p: string, seen = new Set<string>()): string {
  const abs = path.resolve(p);
  try { return fs.realpathSync(abs); } catch { /* walk existing ancestor / dangling symlink */ }
  const tail: string[] = [];
  for (let cur = abs; ; ) {
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        if (seen.has(cur)) return tail.length ? path.join(cur, ...tail.reverse()) : cur;
        seen.add(cur);
        const target = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
        return resolveCanonicalPath(tail.length ? path.join(target, ...tail.reverse()) : target, seen);
      }
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return tail.length ? path.join(cur, ...tail.reverse()) : cur;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

export function isCanonicalWithinDir(targetPath: string, allowedDir: string): boolean {
  const lexAllowed = path.resolve(allowedDir), lexTarget = path.resolve(targetPath);
  const realAllowed = resolveCanonicalPath(lexAllowed), realTarget = resolveCanonicalPath(lexTarget);
  return isWithinDir(realAllowed, realTarget) && (isWithinDir(lexAllowed, lexTarget) || isWithinDir(realAllowed, lexTarget));
}

export const isBinaryAssetPath = (p: string): boolean => /\.(?:uasset|umap)$/i.test(p.trim());

export function extractMutationPaths(toolName: string, input: Record<string, unknown>, projectDir: string): string[] {
  const out: string[] = [];
  const push = (obj: Record<string, unknown>) => {
    for (const k of ["path", "filePath", "file_path", "target", "destination"]) {
      if (typeof obj[k] === "string" && (obj[k] as string).trim()) out.push(resolveProjectPath(projectDir, (obj[k] as string).trim()));
    }
  };
  push(input);
  for (const list of [input.edits, input.files]) {
    if (Array.isArray(list)) for (const item of list) if (item && typeof item === "object") push(item as Record<string, unknown>);
  }
  const patchText = typeof input.patchText === "string" ? input.patchText : typeof input.patch === "string" ? input.patch : typeof input.diff === "string" ? input.diff : "";
  if (patchText && (toolName === "patch" || toolName === "apply_patch")) {
    for (const re of [/^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/gm, /^\*\*\* Move to:\s*(.+?)\s*$/gm]) {
      for (const m of patchText.matchAll(re)) if (m[1]?.trim()) out.push(resolveProjectPath(projectDir, m[1].trim()));
    }
    if (!out.length) {
      for (const m of patchText.matchAll(/^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t\r\n]+)/gm)) {
        const raw = m[1]?.trim();
        if (raw && raw !== "/dev/null") out.push(resolveProjectPath(projectDir, raw));
      }
    }
  }
  return out;
}

function parseShellSegments(command: string): string[][] {
  const segs: string[][] = [];
  let tokens: string[] = [], cur = "", quote: "'" | '"' | null = null;
  const flushTok = () => { if (cur) { tokens.push(cur); cur = ""; } };
  const flushSeg = () => { flushTok(); if (tokens.length) { segs.push(tokens); tokens = []; } };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") { if (ch === "'") quote = null; else cur += ch; continue; }
    if (ch === "\\" && i + 1 < command.length) { cur += command[++i]!; continue; }
    if (quote === '"') { if (ch === '"') quote = null; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === ";" || ch === "\n" || ch === "|" || (ch === "&" && command[i + 1] === "&")) {
      flushSeg();
      if ((ch === "|" && command[i + 1] === "|") || (ch === "&" && command[i + 1] === "&")) i++;
    } else if (ch === ">") {
      flushTok();
      tokens.push(command[i + 1] === ">" ? (i++, ">>") : ">");
    } else if (/\s/.test(ch)) flushTok();
    else cur += ch;
  }
  flushSeg();
  return segs;
}

function vcsSubcommand(args: string[], valFlags: Set<string>, isGit: boolean): { sub: string; rest: string[] } {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") return { sub: "", rest: args.slice(i + 1) };
    if (valFlags.has(a)) { i++; continue; }
    if ((isGit && (a.startsWith("-C") || a.startsWith("-c")) && a.length > 2) || a.startsWith("-")) continue;
    return { sub: a.toLowerCase(), rest: args.slice(i + 1) };
  }
  return { sub: "", rest: [] };
}

export function detectIrreversibleShell(command: string): string | null {
  for (const tokens of parseShellSegments(command)) {
    for (let i = 0; i + 1 < tokens.length; i++) {
      if ((tokens[i] === ">" || tokens[i] === ">>") && isBinaryAssetPath(tokens[i + 1]!)) return `binary asset overwrite (${tokens[i + 1]})`;
    }
    let idx = 0;
    while (idx < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!) || ["env", "sudo", "command", "exec"].includes(path.basename(tokens[idx]!).toLowerCase()))) {
      const base = path.basename(tokens[idx++]!).toLowerCase();
      if (base === "sudo" || base === "env") while (idx < tokens.length && tokens[idx]!.startsWith("-")) idx += ["-u", "-g", "-C", "-h"].includes(tokens[idx]!) ? 2 : 1;
    }
    if (idx >= tokens.length) continue;
    const cmd = path.basename(tokens[idx]!).toLowerCase().replace(/\.exe$/, "");
    const args = tokens.slice(idx + 1);
    if (SHELL_WRAPPERS.has(cmd)) {
      const cIdx = args.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
      const inner = cIdx >= 0 && args[cIdx + 1] ? detectIrreversibleShell(args[cIdx + 1]!) : null;
      if (inner) return inner;
    } else if (cmd === "git") {
      const { sub, rest } = vcsSubcommand(args, GIT_VAL_FLAGS, true);
      if (sub === "commit" || sub === "push") return `git ${sub}`;
      if (sub === "reset" && rest.includes("--hard")) return "git reset --hard";
      if (sub === "rm" && rest.some(isBinaryAssetPath)) return `binary asset deletion (${rest.find(isBinaryAssetPath)})`;
    } else if (cmd === "svn") {
      const { sub, rest } = vcsSubcommand(args, SVN_VAL_FLAGS, false);
      if (sub === "commit" || sub === "ci") return "svn commit";
      if (sub === "revert") return "svn revert";
      if (["rm", "del", "delete", "remove"].includes(sub) && rest.some(isBinaryAssetPath)) return `binary asset deletion (${rest.find(isBinaryAssetPath)})`;
    } else if (ASSET_WRITE_CMDS.has(cmd)) {
      const asset = args.find(isBinaryAssetPath);
      if (asset) return `binary asset mutation (${asset})`;
    }
  }
  return null;
}

export function snapshotWorkspace(rootDir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.isSymbolicLink() || IGNORED_DIRS.has(e.name)) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        try { out.set(path.relative(rootDir, full).split(path.sep).join("/"), crypto.createHash("sha256").update(fs.readFileSync(full)).digest("hex")); } catch { /* ignore */ }
      }
    }
  };
  walk(rootDir);
  return out;
}

export function diffSnapshots(before: Map<string, string>, after: Map<string, string>): DiskReceipt {
  const modified: string[] = [], added: string[] = [], deleted: string[] = [];
  for (const [f, h] of after) (before.has(f) ? (before.get(f) !== h ? modified : null) : added)?.push(f);
  for (const f of before.keys()) if (!after.has(f)) deleted.push(f);
  return { modified: modified.sort(), added: added.sort(), deleted: deleted.sort() };
}

export function formatDiskReceipt(diff: DiskReceipt): string {
  const total = diff.modified.length + diff.added.length + diff.deleted.length;
  if (!total) return "[disk receipt: 0 files changed on disk]";
  const parts = [
    diff.modified.length ? `modified: ${diff.modified.join(", ")}` : "",
    diff.added.length ? `added: ${diff.added.join(", ")}` : "",
    diff.deleted.length ? `deleted: ${diff.deleted.join(", ")}` : "",
  ].filter(Boolean);
  return `[disk receipt: ${total} ${total === 1 ? "file" : "files"} changed (${parts.join("; ")})]`;
}

function cleanJson(v: unknown): unknown {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : cleanJson(x)));
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (val !== undefined) out[k] = cleanJson(val);
    return out;
  }
  return String(v);
}

export function sanitizeJsonMetadata(v: unknown): Record<string, unknown> {
  const clean = cleanJson(v);
  return clean && typeof clean === "object" && !Array.isArray(clean) ? (clean as Record<string, unknown>) : {};
}
