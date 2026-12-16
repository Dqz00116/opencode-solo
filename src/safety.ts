import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface ShellDecision {
  allowed: boolean;
  reason?: string;
}

export type HighRiskCategory =
  | "vcs_commit"
  | "vcs_push"
  | "vcs_destructive"
  | "asset_delete"
  | "config_overwrite";

export interface HighRiskResult {
  highRisk: boolean;
  category?: HighRiskCategory;
  reason?: string;
  assetPaths: string[];
  command?: string;
}

export interface DaemonRisk {
  risky: boolean;
  reason?: string;
  suggestion?: string;
}

export interface SegmentAnalysis {
  raw: string;
  mutates: boolean;
  reconOnlyBlock?: boolean;
  failClosed: boolean;
  reasons: string[];
  writeTargets: string[];
  isVcsWrite: boolean;
  inlineWrite: boolean;
  inlinePaths: string[];
  cwdAtSegment: string;
}

export interface CommandAnalysis {
  command: string;
  mutates: boolean;
  failClosed: boolean;
  reasons: string[];
  isVcsWrite: boolean;
  segments: SegmentAnalysis[];
}

const MAX_RECURSION_DEPTH = 6;

export function resolveSoloTempDir(tempDir?: string): string {
  if (tempDir) return path.resolve(tempDir);
  if (process.env.SOLO_TEMP_DIR) return path.resolve(process.env.SOLO_TEMP_DIR);
  const baseTmp = path.resolve(os.tmpdir());
  if (path.basename(baseTmp).toLowerCase() === "opencode") return baseTmp;
  return path.join(baseTmp, "opencode");
}

export function isWithinDir(parentDir: string, candidate: string): boolean {
  const parent = path.resolve(parentDir);
  const target = path.resolve(candidate);
  if (parent === target) return true;
  const rel = path.relative(parent, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

const MAX_SYMLINK_HOPS = 16;

export function resolveRealOrAncestorPath(p: string, depth = 0): string {
  const abs = path.resolve(p);
  if (depth > MAX_SYMLINK_HOPS) return abs;
  try {
    return fs.realpathSync(abs);
  } catch {
    // Handle dangling symlinks as well as non-existent leaf paths under existing/symlinked ancestors
    const tail: string[] = [];
    let cur = abs;
    while (true) {
      try {
        const lstat = fs.lstatSync(cur);
        if (lstat.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(cur);
          const resolvedLink = path.resolve(path.dirname(cur), linkTarget);
          const fullTarget = tail.length > 0 ? path.join(resolvedLink, ...tail.reverse()) : resolvedLink;
          return resolveRealOrAncestorPath(fullTarget, depth + 1);
        }
        const realExisting = fs.realpathSync(cur);
        return tail.length > 0 ? path.join(realExisting, ...tail.reverse()) : realExisting;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) {
          return tail.length > 0 ? path.join(cur, ...tail.reverse()) : cur;
        }
        tail.push(path.basename(cur));
        cur = parent;
      }
    }
  }
}

export function isCanonicalWithinDir(targetPath: string, allowedDir: string): boolean {
  const lexicalAllowed = path.resolve(allowedDir);
  const lexicalTarget = path.resolve(targetPath);
  const realAllowed = resolveRealOrAncestorPath(lexicalAllowed);
  const realTarget = resolveRealOrAncestorPath(lexicalTarget);
  if (!isWithinDir(realAllowed, realTarget)) return false;
  // Also ensure the lexical path does not reference a symlink inside another directory (e.g. projectDir/link -> /tmp/opencode)
  if (isWithinDir(lexicalAllowed, lexicalTarget)) return true;
  if (realAllowed !== lexicalAllowed && isWithinDir(realAllowed, lexicalTarget)) return true;
  return false;
}

export function isAssetPath(filePath: string): boolean {
  return /\.(?:uasset|umap)$/i.test(filePath.trim());
}

function stripSurroundingQuotes(token: string): string {
  const t = token.trim();
  if (t.length >= 2) {
    const first = t[0];
    const last = t[t.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return t.slice(1, -1);
    }
  }
  return t;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function resolvePath(raw: string, cwd: string): string {
  const cleaned = expandHome(stripSurroundingQuotes(raw));
  return path.resolve(cwd, cleaned);
}

interface SubstitutionExtraction {
  nested: string[];
  unclosed: boolean;
}

function extractCommandSubstitutions(command: string): SubstitutionExtraction {
  const nested: string[] = [];
  let unclosed = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i++;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = !inDouble;
      continue;
    }

    // $(...) or process substitution <(...) / >(...)
    const isDollarSub = ch === "$" && command[i + 1] === "(" && command[i + 2] !== "(";
    const isProcSub = !inDouble && (ch === "<" || ch === ">") && command[i + 1] === "(";
    if (isDollarSub || isProcSub) {
      const start = i + 2;
      let depth = 1;
      let j = start;
      let subSingle = false;
      let subDouble = false;
      while (j < command.length && depth > 0) {
        const c = command[j]!;
        if (subSingle) {
          if (c === "'") subSingle = false;
          j++;
          continue;
        }
        if (c === "\\" && j + 1 < command.length) {
          j += 2;
          continue;
        }
        if (c === "'" && !subDouble) {
          subSingle = true;
          j++;
          continue;
        }
        if (c === '"') {
          subDouble = !subDouble;
          j++;
          continue;
        }
        if (!subDouble) {
          if (c === "(") depth++;
          else if (c === ")") depth--;
        } else if (c === "$" && command[j + 1] === "(") {
          depth++;
          j += 2;
          continue;
        }
        j++;
      }
      if (depth !== 0) {
        unclosed = true;
        break;
      }
      const inner = command.slice(start, j - 1).trim();
      if (inner.length > 0) nested.push(inner);
      i = j - 1;
      continue;
    }

    // Backtick substitution `...`
    if (ch === "`") {
      const start = i + 1;
      let j = start;
      let closed = false;
      while (j < command.length) {
        const c = command[j]!;
        if (c === "\\" && j + 1 < command.length) {
          j += 2;
          continue;
        }
        if (c === "`") {
          closed = true;
          break;
        }
        j++;
      }
      if (!closed) {
        unclosed = true;
        break;
      }
      const inner = command.slice(start, j).trim();
      if (inner.length > 0) nested.push(inner);
      i = j;
    }
  }

  return { nested, unclosed };
}

function splitSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let inBacktick = false;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      current += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      current += ch + command[i + 1]!;
      i++;
      continue;
    }
    if (quote === '"') {
      current += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "`") {
      inBacktick = !inBacktick;
      current += ch;
      continue;
    }
    if (inBacktick) {
      current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      current += ch;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      current += ch;
      continue;
    }
    if (parenDepth > 0) {
      current += ch;
      continue;
    }
    const next = command[i + 1];
    if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
      segments.push(current);
      current = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|") {
      segments.push(current);
      current = "";
      continue;
    }
    if (ch === "&") {
      const prev = command[i - 1];
      if (prev === ">" || prev === "<" || next === ">") {
        current += ch;
        continue;
      }
      segments.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((s) => s.trim()).filter((s) => s.length > 0);
}

function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  const push = () => {
    if (current.length > 0) {
      tokens.push(current);
      current = "";
    }
  };
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < segment.length) {
        const nextCh = segment[i + 1]!;
        if (nextCh === '"' || nextCh === "\\" || nextCh === "$" || nextCh === "`" || nextCh === "\n") {
          current += nextCh;
          i++;
          continue;
        }
        current += ch;
        continue;
      }
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < segment.length) {
      current += segment[i + 1]!;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    current += ch;
  }
  push();
  return tokens;
}

function commandBase(token: string): string {
  const base = path.basename(token).toLowerCase();
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/i, "");
}

function stripCommandPrefixes(tokens: string[]): { cmd: string; args: string[]; extraCommands: string[] } {
  let i = 0;
  const extraCommands: string[] = [];
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
      i++;
      continue;
    }
    const base = commandBase(t);
    if (base === "sudo") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "-u" || flag === "-g" || flag === "-h" || flag === "-C" || flag === "-p" || flag === "-D") {
          i++;
        }
      }
      continue;
    }
    if (base === "env") {
      i++;
      while (i < tokens.length) {
        const arg = tokens[i]!;
        if (arg === "--") {
          i++;
          break;
        }
        if (arg === "-S" || arg === "--split-string") {
          if (tokens[i + 1]) extraCommands.push(tokens[i + 1]!);
          i += 2;
          continue;
        }
        if (arg.startsWith("--split-string=")) {
          extraCommands.push(arg.slice("--split-string=".length));
          i++;
          continue;
        }
        if (arg === "-u" || arg === "--unset" || arg === "-C" || arg === "--chdir") {
          i += 2;
          continue;
        }
        if (arg.startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          i++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "timeout") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "-k" || flag === "-s" || flag === "--kill-after" || flag === "--signal") {
          i++;
        }
      }
      // Skip duration positional arg
      if (i < tokens.length && /^\d+(?:\.\d+)?[smhd]?$/i.test(tokens[i]!)) {
        i++;
      }
      continue;
    }
    if (base === "nice") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (flag === "-n" || flag === "--adjustment") i++;
      }
      continue;
    }
    if (base === "ionice" || base === "stdbuf") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) {
        const flag = tokens[i]!;
        i++;
        if (
          flag === "-c" ||
          flag === "-n" ||
          flag === "-i" ||
          flag === "-o" ||
          flag === "-e"
        ) {
          i++;
        }
      }
      continue;
    }
    if (base === "command" || base === "time" || base === "nohup" || base === "setsid" || base === "exec") {
      i++;
      while (i < tokens.length && tokens[i]!.startsWith("-")) i++;
      continue;
    }
    break;
  }
  if (i >= tokens.length) return { cmd: "", args: [], extraCommands };
  return { cmd: tokens[i]!, args: tokens.slice(i + 1), extraCommands };
}

interface RedirectHit {
  operator: string;
  target: string;
}

function findRedirects(segment: string): RedirectHit[] {
  const hits: RedirectHit[] = [];
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i]!;
    if (quote) {
      if (ch === quote && (quote === "'" || segment[i - 1] !== "\\")) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch !== ">") continue;
    if (segment[i + 1] === "(") continue; // process substitution handled separately
    let j = i + 1;
    let op = ">";
    if (segment[j] === ">") {
      op = ">>";
      j++;
    }
    while (j < segment.length && /\s/.test(segment[j]!)) j++;
    if (segment[j] === "&") {
      i = j;
      continue;
    }
    let target = "";
    if (segment[j] === '"' || segment[j] === "'") {
      const q = segment[j];
      j++;
      const start = j;
      while (j < segment.length && segment[j] !== q) j++;
      target = segment.slice(start, j);
      if (segment[j] === q) j++;
    } else {
      const start = j;
      while (j < segment.length && !/[\s;|&]/.test(segment[j]!)) j++;
      target = segment.slice(start, j);
    }
    if (target.length > 0) hits.push({ operator: op, target });
    i = j - 1;
  }
  return hits;
}

function isBenignRedirectTarget(target: string): boolean {
  const t = stripSurroundingQuotes(target).toLowerCase();
  return t === "/dev/null" || t === "$null" || t === "nul" || t === "nul:";
}

const WRITE_COMMANDS = new Set([
  "rm",
  "rmdir",
  "rd",
  "del",
  "erase",
  "remove-item",
  "ri",
  "mv",
  "move",
  "move-item",
  "mi",
  "cp",
  "copy",
  "copy-item",
  "cpi",
  "xcopy",
  "robocopy",
  "touch",
  "mkdir",
  "md",
  "new-item",
  "ni",
  "tee",
  "tee-object",
  "ln",
  "link",
  "mklink",
  "chmod",
  "chown",
  "truncate",
  "dd",
  "rename-item",
  "ren",
  "set-content",
  "add-content",
  "out-file",
  "clear-content",
  "set-item",
  "patch",
  "install",
  "attrib",
  "icacls",
  "shred",
  "unlink",
  "mktemp",
]);

const VCS_READ_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "blame",
  "cat-file",
  "describe",
  "grep",
  "shortlog",
  "reflog",
  "remote",
  "tag",
  "branch",
  "config",
  "help",
  "version",
  "info",
  "list",
  "propget",
  "proplist",
  "pget",
  "plist",
  "export",
  "praise",
  "annotate",
]);

const VCS_WRITE_SUBCOMMANDS = new Set([
  "add",
  "commit",
  "push",
  "pull",
  "fetch",
  "reset",
  "checkout",
  "switch",
  "restore",
  "clean",
  "stash",
  "merge",
  "rebase",
  "revert",
  "cherry-pick",
  "rm",
  "mv",
  "apply",
  "am",
  "init",
  "clone",
  "submodule",
  "worktree",
  "gc",
  "prune",
  "ci",
  "delete",
  "del",
  "remove",
  "move",
  "copy",
  "import",
  "propset",
  "pset",
  "propedit",
  "pedit",
  "propdel",
  "pdel",
  "update",
  "up",
  "sw",
  "cleanup",
  "resolved",
  "resolve",
  "lock",
  "unlock",
  "changelist",
]);

const PACKAGE_MUTATING_SUBCOMMANDS = new Set([
  "install",
  "i",
  "add",
  "remove",
  "rm",
  "uninstall",
  "update",
  "upgrade",
  "up",
  "ci",
  "link",
  "unlink",
  "dedupe",
  "prune",
  "purge",
  "autoremove",
  "dist-upgrade",
  "create",
  "init",
]);

const INLINE_WRITE_PATTERNS: RegExp[] = [
  /\bopen\s*\([^)]*,\s*["'][wax+][^"']*["']/i,
  /\bopen\s*\([^)]*mode\s*=\s*["'][wax+][^"']*["']/i,
  /\.write(?:_text|_bytes)?\s*\(/i,
  /\bwriteFile(?:Sync)?\s*\(/i,
  /\bappendFile(?:Sync)?\s*\(/i,
  /\bBun\.write\s*\(/i,
  /\bunlink(?:Sync)?\s*\(/i,
  /\brm(?:Sync)?\s*\(/i,
  /\brmdir(?:Sync)?\s*\(/i,
  /\bmkdir(?:Sync)?\s*\(/i,
  /\brename(?:Sync)?\s*\(/i,
  /\bcopyFile(?:Sync)?\s*\(/i,
  /\btruncate(?:Sync)?\s*\(/i,
  /\bremove\s*\(/i,
  /\brmtree\s*\(/i,
  /\bos\.remove\b/i,
  /\bos\.unlink\b/i,
  /\bos\.rename\b/i,
  /\bos\.replace\b/i,
  /\bos\.mkdir\b/i,
  /\bos\.makedirs\b/i,
  /\bshutil\.(?:copy|copy2|copyfile|copytree|move|rmtree)/i,
  /\bPath\s*\([^)]*\)\s*\.(?:write|unlink|rmdir|rename|replace|mkdir|touch)/i,
  /\bfs\.(?:write|unlink|rm|rename|append|mkdir|copyFile|truncate|openSync|promises\.(?:write|unlink|rm|rename|append|mkdir|copyFile))/i,
  /\bDeno\.(?:write|remove|mkdir|rename|copyFile)/i,
  /\bFile\.(?:write|delete|unlink|rename)/i,
  /\bfile_put_contents\s*\(/i,
  /::\s*WriteAll(?:Bytes|Text|Lines)\s*\(/i,
  /::\s*AppendAll(?:Text|Lines)\s*\(/i,
  /::\s*(?:Delete|Copy|Move|Create)\s*\(/i,
];

const INLINE_SUBPROCESS_PATTERNS: RegExp[] = [
  /\bos\.system\s*\(/i,
  /\bos\.popen\s*\(/i,
  /\bsubprocess\b/i,
  /\bpty\.spawn\b/i,
  /\bchild_process\b/i,
  /\bexecSync\s*\(/i,
  /\bexecFile(?:Sync)?\s*\(/i,
  /\bspawnSync\s*\(/i,
  /\bBun\.spawn(?:Sync)?\s*\(/i,
  /\bBun\.\$/i,
  /\bDeno\.Command\b/i,
  /\b(?:shell_exec|passthru|proc_open|popen)\s*\(/i,
];

const POWERSHELL_STATIC_WRITE_RE =
  /(?:\[(?:System\.)?IO\.File\]|\[IO\.Directory\])::\s*(?:WriteAll(?:Bytes|Text|Lines)|AppendAll(?:Text|Lines)|Create|Delete|Copy|Move)\s*\(/i;

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
  "--exec-path",
]);

const SVN_GLOBAL_VALUE_FLAGS = new Set([
  "--config-dir",
  "--config-option",
  "--username",
  "--password",
  "--targets",
  "-r",
  "--revision",
  "-m",
  "--message",
  "-F",
  "--file",
  "--depth",
  "--changelist",
]);

function extractVcsSubcommand(
  base: "git" | "svn" | "hg",
  args: string[],
): { sub: string; rest: string[] } {
  const valueFlags = base === "git" ? GIT_GLOBAL_VALUE_FLAGS : SVN_GLOBAL_VALUE_FLAGS;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--") {
      return { sub: "", rest: args.slice(i + 1) };
    }
    if (valueFlags.has(a)) {
      i++;
      continue;
    }
    if (base === "git" && (a.startsWith("-C") || a.startsWith("-c")) && a.length > 2) {
      continue;
    }
    if (a.startsWith("-")) continue;
    return { sub: a.toLowerCase(), rest: args.slice(i + 1).map((x) => x.toLowerCase()) };
  }
  return { sub: "", rest: [] };
}

function inlineCodeLooksLikeWrite(code: string): boolean {
  const cleaned = code
    .replace(/\b(?:sys\.)?(?:stdout|stderr)\.write\s*\(/g, "")
    .replace(/\bprocess\.(?:stdout|stderr)\.write\s*\(/g, "");
  return INLINE_WRITE_PATTERNS.some((re) => re.test(cleaned));
}

function inlineCodeHasSubprocess(base: string, code: string): boolean {
  if (INLINE_SUBPROCESS_PATTERNS.some((re) => re.test(code))) return true;
  if ((base === "perl" || base === "ruby" || base === "php") && (/\bsystem\s*\(/i.test(code) || /`[^`]+`/.test(code))) {
    return true;
  }
  return false;
}

function extractInlineCode(cmd: string, args: string[]): string | undefined {
  const base = commandBase(cmd);
  let flag = "";
  if (base === "python" || /^python3(?:\.\d+)?$/.test(base) || base === "py") flag = "-c";
  else if (base === "node" || base === "bun") flag = "-e";
  else if (base === "deno") flag = "eval";
  else if (base === "ruby") flag = "-e";
  else if (base === "php") flag = "-r";
  else if (base === "perl") flag = "-e";
  if (!flag) return undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === flag) {
      if (flag === "eval") return args.slice(i + 1).join(" ");
      return args[i + 1];
    }
    if (flag !== "eval" && a.startsWith(flag) && a.length > flag.length) {
      return a.slice(flag.length);
    }
    if ((base === "node" || base === "bun") && a === "--eval") return args[i + 1];
    if ((base === "node" || base === "bun") && a.startsWith("--eval=")) return a.slice("--eval=".length);
    if (base === "perl" && (a === "-E" || a.startsWith("-E"))) {
      return a.length > 2 ? a.slice(2) : args[i + 1];
    }
  }
  return undefined;
}

interface InlineWriteAnalysis {
  paths: string[];
  hasWrite: boolean;
  hasUnresolvableTarget: boolean;
}

function analyzeInlineWrite(code: string, cwd: string): InlineWriteAnalysis {
  const cleaned = code
    .replace(/\b(?:sys\.)?(?:stdout|stderr)\.write\s*\(/g, "")
    .replace(/\bprocess\.(?:stdout|stderr)\.write\s*\(/g, "");
  const hasWrite = INLINE_WRITE_PATTERNS.some((re) => re.test(cleaned));
  if (!hasWrite) return { paths: [], hasWrite: false, hasUnresolvableTarget: false };

  const literalPaths: string[] = [];
  let hasUnresolvableTarget = false;

  // Inspect each path-taking mutating call site and ensure its path arg(s) are string literals
  const singlePathCallRe =
    /\b(?:open|Path|writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|rm|rmdirSync|rmdir|mkdirSync|mkdir|truncateSync|truncate|remove|rmtree|makedirs|file_put_contents)\s*\(\s*([^,)]+)/g;
  const twoPathCallRe =
    /\b(?:renameSync|rename|copyFileSync|copyFile|replace|copy|copy2|copyfile|copytree|move)\s*\(\s*([^,)]+)\s*,\s*([^,)]+)/g;
  const bunWriteRe = /\bBun\.write\s*\(\s*([^,)]+)/g;

  const extractLiteral = (expr: string): string | null => {
    const trimmed = expr.trim();
    const m = /^(["'])([^"'\\]*(?:\\.[^"'\\]*)*)\1$/.exec(trimmed);
    return m ? m[2]! : null;
  };

  let matchedAnyCall = false;
  let m: RegExpExecArray | null;

  singlePathCallRe.lastIndex = 0;
  while ((m = singlePathCallRe.exec(cleaned)) !== null) {
    // Skip `open(path, 'r')` read-only calls unless mode is missing? For safety, skip explicit read-only 'r'
    const fullAfter = cleaned.slice(m.index, m.index + 160);
    if (/^open\s*\(/i.test(m[0]!) && !/\bopen\s*\([^)]*(?:,\s*["'][wax+]|mode\s*=\s*["'][wax+])/i.test(fullAfter)) {
      continue;
    }
    if (/^Path\s*\(/i.test(m[0]!) && !/^Path\s*\([^)]*\)\s*\.(?:write|unlink|rmdir|rename|replace|mkdir|touch)/i.test(fullAfter)) {
      continue;
    }
    matchedAnyCall = true;
    const lit = extractLiteral(m[1]!);
    if (lit === null) hasUnresolvableTarget = true;
    else literalPaths.push(lit);
  }

  bunWriteRe.lastIndex = 0;
  while ((m = bunWriteRe.exec(cleaned)) !== null) {
    matchedAnyCall = true;
    const lit = extractLiteral(m[1]!);
    if (lit === null) hasUnresolvableTarget = true;
    else literalPaths.push(lit);
  }

  twoPathCallRe.lastIndex = 0;
  while ((m = twoPathCallRe.exec(cleaned)) !== null) {
    matchedAnyCall = true;
    const lit1 = extractLiteral(m[1]!);
    const lit2 = extractLiteral(m[2]!);
    if (lit1 === null || lit2 === null) hasUnresolvableTarget = true;
    if (lit1 !== null) literalPaths.push(lit1);
    if (lit2 !== null) literalPaths.push(lit2);
  }

  if (!matchedAnyCall || literalPaths.length === 0) {
    hasUnresolvableTarget = true;
  }

  return {
    paths: literalPaths.map((p) => resolvePath(p, cwd)),
    hasWrite: true,
    hasUnresolvableTarget,
  };
}

function isWindowsSwitch(token: string): boolean {
  return /^\/(?:\?|[A-Za-z])$/.test(token);
}

function nonFlagArgs(args: string[], flagsWithValue: string[] = []): string[] {
  const out: string[] = [];
  const valueFlags = new Set(flagsWithValue.map((f) => f.toLowerCase()));
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const lower = a.toLowerCase();
    if (valueFlags.has(lower)) {
      i++;
      continue;
    }
    if (a.startsWith("-") || isWindowsSwitch(a)) continue;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(a)) continue;
    out.push(a);
  }
  return out;
}

function powershellTargets(cmd: string, args: string[]): string[] {
  const targets: string[] = [];
  const pathFlags = new Set(["-path", "-literalpath", "-destination", "-filepath", "-outfile"]);
  const skipValueFlags = new Set([
    "-value",
    "-itemtype",
    "-encoding",
    "-type",
    "-filter",
    "-include",
    "-exclude",
    "-name",
  ]);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const lower = a.toLowerCase();
    if (skipValueFlags.has(lower)) {
      i++;
      continue;
    }
    if (pathFlags.has(lower)) {
      if (args[i + 1]) targets.push(args[i + 1]!);
      i++;
      continue;
    }
    if (a.startsWith("-") || isWindowsSwitch(a)) continue;
    targets.push(a);
  }
  if (cmd === "copy-item" || cmd === "cpi") {
    if (targets.length >= 2) return [targets[targets.length - 1]!];
    return targets;
  }
  return targets;
}

function decodeStrictPowerShellBase64(b64: string): string | null {
  const trimmed = b64.trim();
  if (trimmed.length < 4 || trimmed.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)) return null;
  let buf: Buffer;
  try {
    buf = Buffer.from(trimmed, "base64");
  } catch {
    return null;
  }
  if (buf.length < 2 || buf.length % 2 !== 0) return null;
  if (buf.toString("base64") !== trimmed) return null;
  const decoded = buf.toString("utf16le").trim();
  if (decoded.length === 0) return null;
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/.test(decoded)) return null;
  if (!/[A-Za-z0-9]/.test(decoded)) return null;
  return decoded;
}

function extractShellWrapperCommand(base: string, args: string[]): { found: boolean; inner?: string; opaque?: boolean } {
  if (
    base === "bash" ||
    base === "sh" ||
    base === "zsh" ||
    base === "dash" ||
    base === "ksh" ||
    base === "ash" ||
    base === "fish"
  ) {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === "--") break;
      if (a === "-c" || /^-[A-Za-z]*c[A-Za-z]*$/.test(a)) {
        let j = i + 1;
        while (j < args.length && (args[j] === "--" || (args[j]!.startsWith("-") && args[j]!.length > 1))) {
          const skip = args[j]!;
          j++;
          if (skip === "--") break;
        }
        const inner = args[j];
        if (inner && inner.trim().length > 0) return { found: true, inner };
        return { found: true, opaque: true };
      }
      if (a.startsWith("-c") && a.length > 2) {
        return { found: true, inner: a.slice(2) };
      }
      if (a === "-s") {
        return { found: true, opaque: true };
      }
    }
    return { found: false };
  }

  if (base === "cmd") {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i]!.toLowerCase();
      if (lower === "/c" || lower === "/k") {
        const inner = args.slice(i + 1).join(" ").trim();
        if (inner.length > 0) return { found: true, inner };
        return { found: true, opaque: true };
      }
    }
    return { found: false };
  }

  if (base === "powershell" || base === "pwsh") {
    for (let i = 0; i < args.length; i++) {
      const lower = args[i]!.toLowerCase();
      if (/^-(?:c|co[a-z]*)$/i.test(lower)) {
        const inner = args.slice(i + 1).join(" ").trim();
        if (inner.length > 0) return { found: true, inner };
        return { found: true, opaque: true };
      }
      if (/^-(?:e|ec|en[a-z]*)$/i.test(lower)) {
        const b64 = args[i + 1];
        if (!b64) return { found: true, opaque: true };
        const decoded = decodeStrictPowerShellBase64(b64);
        if (decoded) return { found: true, inner: decoded };
        return { found: true, opaque: true };
      }
      if (/^-(?:f|fi|fil|file)$/i.test(lower)) {
        return { found: true, opaque: true };
      }
    }
    return { found: false };
  }

  return { found: false };
}

const DYNAMIC_PACKAGE_EXECUTORS = new Set(["npx", "bunx", "uvx", "pipx"]);

const SAFE_READONLY_PYTHON_MODULES = new Set([
  "json.tool",
  "ast",
  "dis",
  "tokenize",
  "tabnanny",
  "calendar",
  "platform",
  "sysconfig",
  "site",
  "inspect",
  "pydoc",
]);

const ALWAYS_BLOCKED_PYTHON_MODULES = new Set([
  "pip",
  "pip3",
  "ensurepip",
  "venv",
  "virtualenv",
  "http.server",
  "smtpd",
  "ftplib",
  "zipfile",
  "tarfile",
  "compileall",
  "py_compile",
  "webbrowser",
  "simplehttpserver",
  "basehttpserver",
]);

function extractPythonModule(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-m" && args[i + 1]) return args[i + 1]!;
    if (a.startsWith("-m") && a.length > 2) return a.slice(2);
  }
  return undefined;
}

function analyzeSegment(
  segment: string,
  cwd: string,
  depth: number,
  extraSegmentsOut: SegmentAnalysis[],
): SegmentAnalysis {
  const reasons: string[] = [];
  const writeTargets: string[] = [];
  const inlinePaths: string[] = [];
  let mutates = false;
  let reconOnlyBlock = false;
  let failClosed = false;
  let isVcsWrite = false;
  let inlineWrite = false;
  let effectiveCwd = cwd;

  for (const hit of findRedirects(segment)) {
    if (isBenignRedirectTarget(hit.target)) continue;
    mutates = true;
    reasons.push(`output redirect ${hit.operator} ${hit.target}`);
    writeTargets.push(resolvePath(hit.target, effectiveCwd));
  }

  if (POWERSHELL_STATIC_WRITE_RE.test(segment)) {
    mutates = true;
    inlineWrite = true;
    reasons.push("PowerShell .NET static file mutation");
    const psArgMatch = segment.match(
      /::\s*(?:WriteAll(?:Bytes|Text|Lines)|AppendAll(?:Text|Lines)|Create|Delete|Copy|Move)\s*\(\s*["']([^"']+)["']/i,
    );
    if (psArgMatch?.[1]) {
      inlinePaths.push(resolvePath(psArgMatch[1], effectiveCwd));
    } else {
      failClosed = true;
    }
  }

  const tokens = tokenize(segment);
  const { cmd, args, extraCommands } = stripCommandPrefixes(tokens);
  for (const extra of extraCommands) {
    const subAnalysis = analyzeShellCommandInternal(extra, effectiveCwd, depth + 1);
    extraSegmentsOut.push(...subAnalysis.segments);
  }

  if (cmd) {
    const base = commandBase(cmd);
    const lowerArgs = args.map((a) => a.toLowerCase());

    // Dynamic command-name execution via $(...), `...`, or $var expansion in command-verb position
    if (/\$\(|`|^\$[A-Za-z_{?*@#!-]/.test(cmd)) {
      mutates = true;
      failClosed = true;
      reasons.push("dynamic command-name execution via substitution or variable");
    }

    if (base === "cd" || base === "set-location" || base === "pushd" || base === "chdir") {
      const pos = nonFlagArgs(args);
      const target = pos[0] ?? "~";
      effectiveCwd = resolvePath(target, effectiveCwd);
      return {
        raw: segment,
        mutates,
        failClosed,
        reasons,
        writeTargets,
        isVcsWrite,
        inlineWrite,
        inlinePaths,
        cwdAtSegment: effectiveCwd,
      };
    }

    // Shell wrapper recursion (bash -c, sh -c, cmd /c, powershell -Command, etc.)
    const wrapper = extractShellWrapperCommand(base, args);
    if (wrapper.found) {
      if (wrapper.opaque || !wrapper.inner) {
        mutates = true;
        failClosed = true;
        reasons.push(`shell wrapper ${base} has opaque or empty command payload`);
      } else {
        const subAnalysis = analyzeShellCommandInternal(wrapper.inner, effectiveCwd, depth + 1);
        extraSegmentsOut.push(...subAnalysis.segments);
      }
    } else if (base === "find") {
      const execFlags = ["-exec", "-execdir", "-ok", "-okdir"];
      const fprintFlags = ["-fprint", "-fprint0", "-fprintf", "-fls"];
      const searchRoots: string[] = [];
      for (const a of args) {
        if (a.startsWith("-") || a === "(" || a === "!" || a === ",") break;
        searchRoots.push(a);
      }
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (execFlags.includes(a)) {
          mutates = true;
          failClosed = true;
          reasons.push(`find ${a} executes arbitrary commands`);
        } else if (a === "-delete") {
          mutates = true;
          reasons.push("find -delete removes files");
          const roots = searchRoots.length > 0 ? searchRoots : ["."];
          writeTargets.push(...roots.map((r) => resolvePath(r, effectiveCwd)));
        } else if (fprintFlags.includes(a)) {
          mutates = true;
          reasons.push(`find ${a} writes output file`);
          const outFile = args[i + 1];
          writeTargets.push(outFile ? resolvePath(outFile, effectiveCwd) : effectiveCwd);
          if (outFile) i++;
        }
      }
    } else if (base === "xargs") {
      mutates = true;
      failClosed = true;
      reasons.push("xargs executes commands with dynamic piped arguments");
    } else if (base === "tar") {
      const toStdout = args.some((a) => a === "-O" || a === "--to-stdout");
      let fileTarget: string | undefined;
      let dirTarget: string | undefined;
      let mutatingAction = false;
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-f" || a === "--file") {
          fileTarget = args[i + 1];
          i++;
          continue;
        }
        if (a.startsWith("--file=")) {
          fileTarget = a.slice("--file=".length);
          continue;
        }
        if (a === "-C" || a === "--directory") {
          dirTarget = args[i + 1];
          i++;
          continue;
        }
        if (a.startsWith("--directory=")) {
          dirTarget = a.slice("--directory=".length);
          continue;
        }
        if (a === "--extract" || a === "--get" || a === "--create" || a === "--append" || a === "--update" || a === "--delete") {
          mutatingAction = true;
          continue;
        }
        if (a.startsWith("-") && !a.startsWith("--") && /[xcru]/.test(a)) {
          mutatingAction = true;
          const fIdx = a.indexOf("f");
          if (fIdx >= 0 && fIdx < a.length - 1) {
            fileTarget = a.slice(fIdx + 1);
          } else if (fIdx === a.length - 1 && args[i + 1]) {
            fileTarget = args[i + 1];
            i++;
          }
          continue;
        }
        if (i === 0 && /^[A-Za-z]+$/.test(a) && /[xcru]/.test(a)) {
          mutatingAction = true;
          if (a.includes("f") && args[i + 1]) {
            fileTarget = args[i + 1];
            i++;
          }
        }
      }
      const isCreateOnly = args.some((a, idx) =>
        a === "--create" || a === "--append" || a === "--update" ||
        (a.startsWith("-") && !a.startsWith("--") && /[cru]/.test(a) && !a.includes("x")) ||
        (idx === 0 && /^[A-Za-z]+$/.test(a) && /[cru]/.test(a) && !a.includes("x")),
      );
      if (mutatingAction) {
        if (isCreateOnly && (!fileTarget || fileTarget === "-")) {
          // streaming archive to stdout is read-only
        } else if (!isCreateOnly && toStdout) {
          // extracting to stdout is read-only
        } else {
          mutates = true;
          reasons.push("tar modifies filesystem");
          if (isCreateOnly && fileTarget && fileTarget !== "-") {
            writeTargets.push(resolvePath(fileTarget, effectiveCwd));
          } else {
            writeTargets.push(resolvePath(dirTarget ?? ".", effectiveCwd));
          }
        }
      }
    } else if (base === "unzip") {
      const readOnlyUnzip = args.some((a) => a === "-l" || a === "-p" || a === "-t" || a === "-Z");
      if (!readOnlyUnzip) {
        mutates = true;
        reasons.push("unzip extracts files to disk");
        let destDir = ".";
        for (let i = 0; i < args.length; i++) {
          if (args[i] === "-d" && args[i + 1]) {
            destDir = args[i + 1]!;
            break;
          }
        }
        writeTargets.push(resolvePath(destDir, effectiveCwd));
      }
    } else if (
      base === "gunzip" ||
      base === "bunzip2" ||
      base === "unxz" ||
      base === "gzip" ||
      base === "bzip2" ||
      base === "xz"
    ) {
      const toStdout = args.some(
        (a) => a === "-c" || a === "--stdout" || a === "--to-stdout" || a === "-l" || a === "--list" || a === "-t" || a === "--test",
      );
      if (!toStdout) {
        mutates = true;
        reasons.push(`${base} modifies files in-place`);
        const pos = nonFlagArgs(args);
        const list = pos.length > 0 ? pos : ["."];
        writeTargets.push(...list.map((p) => resolvePath(p, effectiveCwd)));
      }
    } else if (base === "rsync") {
      const dryRun = args.some((a) => a === "-n" || a === "--dry-run" || a === "--list-only");
      if (!dryRun) {
        mutates = true;
        reasons.push("rsync writes destination files");
        const pos = nonFlagArgs(args, ["-e", "--rsh", "--exclude", "--include", "--filter", "--log-file"]);
        const dest = pos[pos.length - 1] ?? ".";
        writeTargets.push(resolvePath(dest, effectiveCwd));
      }
    } else if (base === "sed" || base === "gsed") {
      const inPlace = args.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place");
      if (inPlace) {
        mutates = true;
        reasons.push("sed in-place edit");
        const pos = nonFlagArgs(args, ["-e", "-f", "--expression", "--file"]);
        let candidates = pos;
        if (candidates.length > 1 && /^s(.)/.test(candidates[0]!)) {
          if (candidates[0]!.startsWith("s/") && candidates[0]!.split("/").length >= 4) {
            candidates = candidates.slice(1);
          }
        }
        if (candidates.length > 0) {
          writeTargets.push(resolvePath(candidates[candidates.length - 1]!, effectiveCwd));
        } else {
          writeTargets.push(effectiveCwd);
        }
      }
    } else if (base === "perl") {
      const inPlace = args.some((a) => a === "-i" || a.startsWith("-i"));
      if (inPlace) {
        mutates = true;
        reasons.push("perl in-place edit");
        const pos = nonFlagArgs(args, ["-e", "-E", "-f"]);
        const candidates = pos.length > 1 ? pos.slice(1) : pos;
        writeTargets.push(resolvePath(candidates[candidates.length - 1] ?? ".", effectiveCwd));
      }
    } else if (base === "awk" || base === "gawk") {
      const inPlace = args.some((a) => a.toLowerCase() === "inplace" || a === "-i");
      if (inPlace) {
        mutates = true;
        reasons.push("awk in-place edit");
        const pos = nonFlagArgs(args, ["-e", "-f"]);
        const candidates = pos.length > 1 ? pos.slice(1) : pos;
        writeTargets.push(resolvePath(candidates[candidates.length - 1] ?? ".", effectiveCwd));
      }
    } else if (WRITE_COMMANDS.has(base)) {
      mutates = true;
      reasons.push(`file mutation command: ${base}`);
      if (base === "dd") {
        for (const a of args) {
          if (a.toLowerCase().startsWith("of=")) {
            writeTargets.push(resolvePath(a.slice(3), effectiveCwd));
          }
        }
        if (writeTargets.length === 0) writeTargets.push(effectiveCwd);
      } else if (
        base === "set-content" ||
        base === "add-content" ||
        base === "out-file" ||
        base === "clear-content" ||
        base === "remove-item" ||
        base === "tee-object" ||
        base === "rename-item"
      ) {
        writeTargets.push(...powershellTargets(base, args).map((p) => resolvePath(p, effectiveCwd)));
      } else if (
        base === "copy-item" ||
        base === "cpi" ||
        base === "copy" ||
        base === "cp" ||
        base === "xcopy" ||
        base === "robocopy"
      ) {
        const pos = nonFlagArgs(args);
        const dest = pos[pos.length - 1] ?? ".";
        writeTargets.push(resolvePath(dest, effectiveCwd));
      } else if (base === "install") {
        let targetDir: string | undefined;
        for (let i = 0; i < args.length; i++) {
          if ((args[i] === "-t" || args[i] === "--target-directory") && args[i + 1]) {
            targetDir = args[i + 1];
            break;
          }
        }
        if (targetDir) {
          writeTargets.push(resolvePath(targetDir, effectiveCwd));
        } else {
          const pos = nonFlagArgs(args, ["-m", "-o", "-g", "-S"]);
          const dest = pos[pos.length - 1] ?? ".";
          writeTargets.push(resolvePath(dest, effectiveCwd));
        }
      } else if (base === "move-item" || base === "mi" || base === "move" || base === "mv") {
        const pos = nonFlagArgs(args);
        const list = pos.length > 0 ? pos : ["."];
        writeTargets.push(...list.map((p) => resolvePath(p, effectiveCwd)));
      } else if (base === "chmod" || base === "chown") {
        const pos = nonFlagArgs(args);
        const list = pos.length > 1 ? pos.slice(1) : pos;
        writeTargets.push(...list.map((p) => resolvePath(p, effectiveCwd)));
      } else if (base === "ln" || base === "link" || base === "mklink") {
        failClosed = true;
        reasons.push(`link/symlink creation (${base}) is forbidden in sandbox`);
        const pos = nonFlagArgs(args);
        const dest = pos.length >= 2 ? pos[pos.length - 1]! : pos[0] ?? ".";
        writeTargets.push(resolvePath(dest, effectiveCwd));
      } else if (base === "new-item" || base === "ni") {
        const isLinkType = lowerArgs.some((a) => /^(?:symboliclink|junction|hardlink)$/.test(a));
        if (isLinkType) {
          failClosed = true;
          reasons.push("PowerShell link/junction creation is forbidden in sandbox");
        }
        writeTargets.push(...powershellTargets(base, args).map((p) => resolvePath(p, effectiveCwd)));
      } else if (base === "patch") {
        const pos = nonFlagArgs(args, ["-p", "-i", "-d", "--input", "--directory"]);
        if (pos.length > 0) {
          writeTargets.push(resolvePath(pos[pos.length - 1]!, effectiveCwd));
        } else {
          writeTargets.push(effectiveCwd);
        }
      } else {
        const pos = nonFlagArgs(args, ["-m", "-t"]);
        const list = pos.length > 0 ? pos : ["."];
        writeTargets.push(...list.map((p) => resolvePath(p, effectiveCwd)));
      }
    } else if (base === "git" || base === "svn" || base === "hg") {
      const { sub, rest } = extractVcsSubcommand(base, args);
      let writeSub = false;
      if (base === "git") {
        if (sub === "stash") {
          writeSub = !(rest[0] === "list" || rest[0] === "show");
        } else if (sub === "branch") {
          const readFlags = ["-a", "--all", "-r", "--remotes", "-l", "--list", "-v", "-vv", "--verbose"];
          writeSub = rest.some(
            (a) => !readFlags.includes(a) && !a.startsWith("--format") && !a.startsWith("--sort"),
          );
        } else if (sub === "tag") {
          writeSub = !(
            rest.length === 0 || rest.every((a) => a === "-l" || a === "--list" || a.startsWith("-n"))
          );
        } else if (sub === "config") {
          writeSub = !rest.some(
            (a) => a === "--get" || a === "--get-all" || a === "--list" || a === "-l" || a === "--show-origin",
          );
        } else if (sub === "submodule") {
          writeSub = rest[0] !== "status" && rest[0] !== "summary";
        } else if (sub === "worktree") {
          writeSub = rest[0] !== "list";
        } else if (sub === "remote") {
          writeSub = !(rest.length === 0 || rest[0] === "-v" || rest[0] === "show" || rest[0] === "get-url");
        } else {
          writeSub = VCS_WRITE_SUBCOMMANDS.has(sub);
        }
      } else {
        if (sub === "revert") writeSub = true;
        else if (VCS_READ_SUBCOMMANDS.has(sub)) writeSub = false;
        else writeSub = VCS_WRITE_SUBCOMMANDS.has(sub);
      }
      if (writeSub) {
        mutates = true;
        isVcsWrite = true;
        reasons.push(`VCS write command: ${base} ${sub}`.trim());
        writeTargets.push(effectiveCwd);
      }
    } else if (DYNAMIC_PACKAGE_EXECUTORS.has(base)) {
      mutates = true;
      failClosed = true;
      reasons.push(`dynamic package executor: ${base}`);
      writeTargets.push(effectiveCwd);
    } else if (
      base === "npm" ||
      base === "pnpm" ||
      base === "yarn" ||
      base === "bun" ||
      base === "pip" ||
      base === "pip3" ||
      base === "apt" ||
      base === "apt-get" ||
      base === "brew" ||
      base === "cargo" ||
      base === "go" ||
      base === "poetry" ||
      base === "uv" ||
      base === "conda"
    ) {
      let sub = lowerArgs[0] ?? "";
      if ((base === "uv" || base === "conda") && sub === "pip") {
        sub = lowerArgs.find((a, idx) => idx > 0 && !a.startsWith("-")) ?? sub;
      }
      const isDynamicRunner =
        ((base === "pnpm" || base === "yarn") && (sub === "dlx" || sub === "exec")) ||
        (base === "npm" && sub === "exec") ||
        (base === "bun" && sub === "x");
      const isPackageMutation =
        (base === "go" && ["install", "get"].includes(sub)) ||
        (base !== "go" && PACKAGE_MUTATING_SUBCOMMANDS.has(sub));
      if (isDynamicRunner) {
        mutates = true;
        failClosed = true;
        reasons.push(`dynamic package executor: ${base} ${sub}`.trim());
        writeTargets.push(effectiveCwd);
      } else if (isPackageMutation) {
        mutates = true;
        failClosed = true;
        reasons.push(`package manager mutation: ${base} ${sub}`.trim());
        writeTargets.push(effectiveCwd);
      }
    } else if (base === "curl") {
      let outputDir: string | undefined;
      for (let i = 0; i < args.length; i++) {
        if (args[i] === "--output-dir" && args[i + 1]) {
          outputDir = args[i + 1];
        } else if (args[i]!.startsWith("--output-dir=")) {
          outputDir = args[i]!.slice("--output-dir=".length);
        }
      }
      for (let i = 0; i < args.length; i++) {
        const a = args[i]!;
        if (a === "-o" || a === "--output") {
          const dest = args[i + 1];
          if (dest && dest !== "-" && !isBenignRedirectTarget(dest)) {
            mutates = true;
            reasons.push("curl writes file");
            writeTargets.push(resolvePath(dest, effectiveCwd));
          }
          i++;
        } else if (a.startsWith("--output=")) {
          const dest = a.slice("--output=".length);
          if (dest && dest !== "-" && !isBenignRedirectTarget(dest)) {
            mutates = true;
            reasons.push("curl writes file");
            writeTargets.push(resolvePath(dest, effectiveCwd));
          }
        } else if (a.startsWith("-o") && a.length > 2) {
          const dest = a.slice(2);
          if (dest !== "-" && !isBenignRedirectTarget(dest)) {
            mutates = true;
            reasons.push("curl writes file");
            writeTargets.push(resolvePath(dest, effectiveCwd));
          }
        } else if (
          a === "-O" ||
          a === "--remote-name" ||
          a === "--remote-name-all" ||
          (a.startsWith("-") && !a.startsWith("--") && a.includes("O"))
        ) {
          mutates = true;
          reasons.push("curl writes remote file");
          writeTargets.push(resolvePath(outputDir ?? ".", effectiveCwd));
        }
      }
    } else if (base === "wget") {
      const isSpider = args.some((a) => a === "--spider");
      const isInfoOnly = args.some((a) => a === "--version" || a === "-V" || a === "--help" || a === "-h");
      if (!isSpider && !isInfoOnly) {
        let sawOutputDoc = false;
        let prefixDir: string | undefined;
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!;
          if ((a === "-P" || a === "--directory-prefix") && args[i + 1]) {
            prefixDir = args[i + 1];
          } else if (a.startsWith("--directory-prefix=")) {
            prefixDir = a.slice("--directory-prefix=".length);
          }
        }
        for (let i = 0; i < args.length; i++) {
          const a = args[i]!;
          if (a === "-O" || a === "--output-document") {
            sawOutputDoc = true;
            const dest = args[i + 1];
            if (dest && dest !== "-" && !isBenignRedirectTarget(dest)) {
              mutates = true;
              reasons.push("wget writes file");
              writeTargets.push(resolvePath(dest, effectiveCwd));
            }
            i++;
          } else if (a.startsWith("--output-document=")) {
            sawOutputDoc = true;
            const dest = a.slice("--output-document=".length);
            if (dest && dest !== "-" && !isBenignRedirectTarget(dest)) {
              mutates = true;
              reasons.push("wget writes file");
              writeTargets.push(resolvePath(dest, effectiveCwd));
            }
          } else if (a.startsWith("-O") && a.length > 2) {
            sawOutputDoc = true;
            const dest = a.slice(2);
            if (dest !== "-" && !isBenignRedirectTarget(dest)) {
              mutates = true;
              reasons.push("wget writes file");
              writeTargets.push(resolvePath(dest, effectiveCwd));
            }
          }
        }
        if (!sawOutputDoc && args.some((a) => !a.startsWith("-"))) {
          mutates = true;
          reasons.push("wget downloads file to disk by default");
          writeTargets.push(resolvePath(prefixDir ?? ".", effectiveCwd));
        }
      }
    } else if (base === "eval" || base === "invoke-expression" || base === "iex") {
      mutates = true;
      failClosed = true;
      reasons.push("dynamic shell evaluation");
      writeTargets.push(effectiveCwd);
    }

    // Python -m <module> mutator/server guard
    if (base === "python" || /^python3(?:\.\d+)?$/.test(base) || base === "py") {
      const pyMod = extractPythonModule(args);
      if (pyMod) {
        const modLower = pyMod.toLowerCase();
        if (ALWAYS_BLOCKED_PYTHON_MODULES.has(modLower)) {
          mutates = true;
          failClosed = true;
          reasons.push(`python -m ${pyMod} mutator/server module blocked`);
        } else if (!SAFE_READONLY_PYTHON_MODULES.has(modLower)) {
          reconOnlyBlock = true;
          reasons.push(`python -m ${pyMod} is not on read-only recon module allowlist`);
        }
      }
    }

    // Inline code inspection for python/node/bun/deno/ruby/php/perl
    if (
      base === "python" ||
      /^python3(?:\.\d+)?$/.test(base) ||
      base === "py" ||
      base === "node" ||
      base === "bun" ||
      base === "deno" ||
      base === "ruby" ||
      base === "php" ||
      base === "perl"
    ) {
      const code = extractInlineCode(cmd, args);
      if (code) {
        if (inlineCodeHasSubprocess(base, code)) {
          mutates = true;
          failClosed = true;
          inlineWrite = true;
          reasons.push(`inline ${base} script invokes subprocess execution`);
        }
        const inline = analyzeInlineWrite(code, effectiveCwd);
        if (inline.hasWrite) {
          mutates = true;
          inlineWrite = true;
          reasons.push(`inline ${base} script performs write/delete`);
          inlinePaths.push(...inline.paths);
          if (inline.hasUnresolvableTarget) {
            failClosed = true;
          }
        }
      }
    }
  }

  if (mutates && writeTargets.length === 0 && !inlineWrite) {
    writeTargets.push(effectiveCwd);
  }

  return {
    raw: segment,
    mutates,
    reconOnlyBlock,
    failClosed,
    reasons,
    writeTargets,
    isVcsWrite,
    inlineWrite,
    inlinePaths,
    cwdAtSegment: effectiveCwd,
  };
}

function tokensStartWithCd(segment: string): boolean {
  const { cmd } = stripCommandPrefixes(tokenize(segment));
  const base = commandBase(cmd);
  return base === "cd" || base === "set-location" || base === "pushd" || base === "chdir";
}

function analyzeShellCommandInternal(command: string, baseCwd: string, depth: number): CommandAnalysis {
  let cwd = path.resolve(baseCwd);
  if (depth > MAX_RECURSION_DEPTH) {
    const seg: SegmentAnalysis = {
      raw: command,
      mutates: true,
      failClosed: true,
      reasons: ["shell nesting depth exceeded safety limit"],
      writeTargets: [cwd],
      isVcsWrite: false,
      inlineWrite: false,
      inlinePaths: [],
      cwdAtSegment: cwd,
    };
    return {
      command,
      mutates: true,
      failClosed: true,
      reasons: seg.reasons,
      isVcsWrite: false,
      segments: [seg],
    };
  }

  const segments: SegmentAnalysis[] = [];

  // Extract command substitutions $(...), `...`, <(...), >(...) outside single quotes
  const subs = extractCommandSubstitutions(command);
  if (subs.unclosed) {
    segments.push({
      raw: command,
      mutates: true,
      failClosed: true,
      reasons: ["unclosed command substitution"],
      writeTargets: [cwd],
      isVcsWrite: false,
      inlineWrite: false,
      inlinePaths: [],
      cwdAtSegment: cwd,
    });
  }
  for (const nestedCmd of subs.nested) {
    const nestedAnalysis = analyzeShellCommandInternal(nestedCmd, cwd, depth + 1);
    segments.push(...nestedAnalysis.segments);
  }

  for (const rawSegment of splitSegments(command)) {
    const extraSegments: SegmentAnalysis[] = [];
    const seg = analyzeSegment(rawSegment, cwd, depth, extraSegments);
    if (seg.cwdAtSegment !== cwd && tokensStartWithCd(rawSegment)) {
      cwd = seg.cwdAtSegment;
    }
    segments.push(seg, ...extraSegments);
  }

  const mutating = segments.filter((s) => s.mutates);
  return {
    command,
    mutates: mutating.length > 0,
    failClosed: segments.some((s) => s.failClosed),
    reasons: mutating.flatMap((s) => s.reasons),
    isVcsWrite: segments.some((s) => s.isVcsWrite),
    segments,
  };
}

export function analyzeShellCommand(command: string, options?: { baseCwd?: string }): CommandAnalysis {
  return analyzeShellCommandInternal(command, options?.baseCwd ?? process.cwd(), 0);
}

export function isReadOnlyShellCommand(command: string): ShellDecision {
  const analysis = analyzeShellCommand(command, { baseCwd: process.cwd() });
  const reconBlocked = analysis.segments.filter((s) => s.mutates || s.reconOnlyBlock);
  if (reconBlocked.length === 0) return { allowed: true };
  const reasons = reconBlocked.flatMap((s) => s.reasons);
  return { allowed: false, reason: reasons.join("; ") || "command mutates files or workspace state" };
}

export function checkAuditorShellCommand(
  command: string,
  projectDir: string,
  tempDir?: string,
  baseCwd?: string,
): ShellDecision {
  const allowedTemp = resolveSoloTempDir(tempDir);
  const analysis = analyzeShellCommand(command, { baseCwd: baseCwd ?? projectDir });
  if (!analysis.mutates) return { allowed: true };
  for (const seg of analysis.segments) {
    if (!seg.mutates) continue;
    if (seg.isVcsWrite) {
      return {
        allowed: false,
        reason: `auditor cannot run VCS write commands in workspace (${seg.reasons.join("; ")})`,
      };
    }
    if (seg.failClosed) {
      return {
        allowed: false,
        reason: `auditor blocked fail-closed command (${seg.reasons.join("; ") || "unverifiable mutation target"})`,
      };
    }
    if (seg.inlineWrite) {
      if (seg.inlinePaths.length === 0) {
        return {
          allowed: false,
          reason: `inline script writes without a statically confined target inside ${allowedTemp}`,
        };
      }
      for (const p of seg.inlinePaths) {
        if (!isCanonicalWithinDir(p, allowedTemp)) {
          return {
            allowed: false,
            reason: `inline script write target is outside auditor temp sandbox ${allowedTemp}: ${p}`,
          };
        }
      }
    }
    // Always check writeTargets (e.g. redirects) even when inlineWrite is also true, using canonical symlink resolution!
    for (const target of seg.writeTargets) {
      if (!isCanonicalWithinDir(target, allowedTemp)) {
        return {
          allowed: false,
          reason: `auditor may only mutate temporary probe files under ${allowedTemp}; blocked target ${target} (${seg.reasons.join("; ")})`,
        };
      }
    }
    if (!seg.inlineWrite && seg.writeTargets.length === 0) {
      return {
        allowed: false,
        reason: `auditor mutation without a confined target inside ${allowedTemp} (${seg.reasons.join("; ")})`,
      };
    }
  }
  return { allowed: true };
}

function hasUnquotedBackground(command: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote && (quote === "'" || command[i - 1] !== "\\")) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch !== "&") continue;
    const prev = command[i - 1];
    const next = command[i + 1];
    if (next === "&") {
      i++;
      continue;
    }
    if (prev === "&" || prev === ">" || prev === "<" || next === ">") continue;
    return true;
  }
  return false;
}

export function detectDaemonFdLeakRisk(command: string): DaemonRisk {
  const trimmed = command.trim();
  if (trimmed.length === 0) return { risky: false };
  const lowered = trimmed.toLowerCase();
  const hasBackground = hasUnquotedBackground(trimmed);
  const daemonish =
    hasBackground ||
    /\bnohup\b/.test(lowered) ||
    /\bsetsid\b/.test(lowered) ||
    /\bstart-process\b/.test(lowered) ||
    /\bstart-job\b/.test(lowered) ||
    /\bllmctl\s+use\b/.test(lowered) ||
    /\bdaemonize\b/.test(lowered);
  if (!daemonish) return { risky: false };

  const allStreamsRedirect = /(?:^|[\s;|])(?:\*>|&>)\s*[^\s;&|]+/.test(trimmed);
  const stdoutRedirected =
    allStreamsRedirect ||
    /(?:^|[^0-9&>\w])1?>\s*(?!&)(?:\/dev\/null|\$null|NUL|[^\s;&|]+)/i.test(trimmed);
  const stderrRedirected =
    allStreamsRedirect ||
    /(?:^|[^&>\w])2>\s*(?!&)(?:\/dev\/null|\$null|NUL|[^\s;&|]+)/i.test(trimmed) ||
    /2>&1/.test(trimmed);
  if (stdoutRedirected && stderrRedirected) return { risky: false };
  const missing: string[] = [];
  if (!stdoutRedirected) missing.push("stdout");
  if (!stderrRedirected) missing.push("stderr");
  return {
    risky: true,
    reason: `background/daemon command lacks stdio detachment (${missing.join(" and ")} not redirected); inherited pipe FDs can keep the tool call hanging.`,
    suggestion: "Detach all stdio, e.g. `nohup <cmd> >/tmp/<name>.log 2>&1 </dev/null &`.",
  };
}

function detectBgVcsOrAssetRisk(text: string, explicitPath?: string, depth = 0): HighRiskResult {
  const assetPaths: string[] = [];
  const assetMatches = text.match(/[A-Za-z0-9_./\\*-]+\.(?:uasset|umap)/gi) ?? [];
  assetPaths.push(...assetMatches);
  if (explicitPath && isAssetPath(explicitPath)) assetPaths.push(explicitPath);

  const hasDeleteVerb =
    /\b(?:rm|del|delete|erase|remove-item|rmdir|unlink|svn\s+(?:delete|del|remove|rm)|git\s+rm|remove\s+file|os\.remove|os\.unlink|shutil\.rmtree|unlinkSync|rmSync)\b|(?:^|\s)-delete(?:\s|$)|\.unlink\s*\(/i.test(
      text,
    );
  const hasOverwriteVerb =
    /(?:>>?|\b(?:cp|copy|copy-item|mv|move|move-item|set-content|add-content|out-file|tee|write|edit|patch|truncate|writeFile(?:Sync)?|Bun\.write)\b|::\s*WriteAll(?:Bytes|Text|Lines)|\bopen\s*\([^)]*,\s*["'][wax+]|\.write_(?:bytes|text)\s*\()/i.test(
      text,
    );
  if (
    assetPaths.length > 0 &&
    (hasDeleteVerb || hasOverwriteVerb || (explicitPath && isAssetPath(explicitPath) && text.trim().length === 0))
  ) {
    return {
      highRisk: true,
      category: "asset_delete",
      reason: `${hasDeleteVerb ? "deletion" : "overwrite"} of binary Unreal asset(s): ${assetPaths.join(", ")}`,
      assetPaths: [...new Set(assetPaths)],
      command: text,
    };
  }

  if (/\.config[\\/]opencode[\\/]opencode\.jsonc?(?![A-Za-z0-9])/i.test(text)) {
    const writes =
      /(?:>>?|\b(?:write|set-content|out-file|edit|patch|rm|del|delete|remove-item|cp|copy|mv|move|tee|writeFile(?:Sync)?|Bun\.write|os\.remove)\b|\bopen\s*\([^)]*,\s*["'][wax+])/i.test(
        text,
      );
    if (writes) {
      return {
        highRisk: true,
        category: "config_overwrite",
        reason: "overwrite of live ~/.config/opencode/opencode.json(c) configuration",
        assetPaths: [],
        command: text,
      };
    }
  }

  // Recursively check nested command substitutions
  if (depth < MAX_RECURSION_DEPTH) {
    const subs = extractCommandSubstitutions(text);
    for (const nested of subs.nested) {
      const nestedRisk = detectBgVcsOrAssetRisk(nested, undefined, depth + 1);
      if (nestedRisk.highRisk) return { ...nestedRisk, command: text };
    }
  }

  const segments = splitSegments(text);
  for (const segment of segments) {
    const { cmd, args, extraCommands } = stripCommandPrefixes(tokenize(segment));
    if (depth < MAX_RECURSION_DEPTH) {
      for (const extra of extraCommands) {
        const extraRisk = detectBgVcsOrAssetRisk(extra, undefined, depth + 1);
        if (extraRisk.highRisk) return { ...extraRisk, command: text };
      }
    }
    if (!cmd) continue;
    const base = commandBase(cmd);

    // Unwrap shell wrappers (bash -c, sh -c, cmd /c, powershell -Command, etc.)
    if (depth < MAX_RECURSION_DEPTH) {
      const wrapper = extractShellWrapperCommand(base, args);
      if (wrapper.found && wrapper.inner) {
        const innerRisk = detectBgVcsOrAssetRisk(wrapper.inner, undefined, depth + 1);
        if (innerRisk.highRisk) return { ...innerRisk, command: text };
      }
      // Check inline code strings for high-risk VCS commands (e.g. subprocess.run(['git', 'push']))
      const inlineCode = extractInlineCode(cmd, args);
      if (inlineCode) {
        if (/["']git["']\s*,\s*["']commit["']|\bgit\s+commit\b/i.test(inlineCode)) {
          return {
            highRisk: true,
            category: "vcs_commit",
            reason: "inline script invokes git commit",
            assetPaths: [],
            command: text,
          };
        }
        if (/["']git["']\s*,\s*["']push["']|\bgit\s+push\b/i.test(inlineCode)) {
          return {
            highRisk: true,
            category: "vcs_push",
            reason: "inline script invokes git push",
            assetPaths: [],
            command: text,
          };
        }
        if (/["']svn["']\s*,\s*["'](?:commit|ci)["']|\bsvn\s+(?:commit|ci)\b/i.test(inlineCode)) {
          return {
            highRisk: true,
            category: "vcs_commit",
            reason: "inline script invokes svn commit",
            assetPaths: [],
            command: text,
          };
        }
        if (
          /\bgit\s+reset\s+--hard\b|\bsvn\s+revert\b/i.test(inlineCode) ||
          (/["']git["']\s*,\s*["']reset["']/.test(inlineCode) && /["']--hard["']/.test(inlineCode))
        ) {
          return {
            highRisk: true,
            category: "vcs_destructive",
            reason: "inline script invokes destructive VCS operation",
            assetPaths: [],
            command: text,
          };
        }
      }
    }

    if (base === "git") {
      const { sub, rest } = extractVcsSubcommand("git", args);
      if (sub === "commit") {
        return {
          highRisk: true,
          category: "vcs_commit",
          reason: "git commit mutates repository history",
          assetPaths: [],
          command: text,
        };
      }
      if (sub === "push") {
        return {
          highRisk: true,
          category: "vcs_push",
          reason: "git push publishes commits to a remote",
          assetPaths: [],
          command: text,
        };
      }
      if (
        (sub === "reset" && rest.includes("--hard")) ||
        (sub === "clean" && rest.some((a) => /^-[a-z]*f/i.test(a))) ||
        (sub === "checkout" && rest.includes("--")) ||
        sub === "rebase"
      ) {
        return {
          highRisk: true,
          category: "vcs_destructive",
          reason: `git ${sub} can discard working tree changes`,
          assetPaths: [],
          command: text,
        };
      }
    }
    if (base === "svn") {
      const { sub } = extractVcsSubcommand("svn", args);
      if (sub === "commit" || sub === "ci") {
        return {
          highRisk: true,
          category: "vcs_commit",
          reason: "svn commit mutates repository history",
          assetPaths: [],
          command: text,
        };
      }
      if (sub === "revert") {
        return {
          highRisk: true,
          category: "vcs_destructive",
          reason: "svn revert discards local working copy changes",
          assetPaths: [],
          command: text,
        };
      }
    }
  }
  return { highRisk: false, assetPaths: [] };
}

export function checkHighRiskMutation(commandOrPath: string, filePath?: string): HighRiskResult {
  const text = String(commandOrPath ?? "").trim();
  if (!text && !filePath) return { highRisk: false, assetPaths: [] };
  const combined = filePath ? `${text} ${filePath}` : text;
  const result = detectBgVcsOrAssetRisk(combined, filePath);
  if (result.highRisk) return { ...result, command: text };
  if (filePath && /\.config[\\/]opencode[\\/]opencode\.jsonc?/i.test(filePath)) {
    return {
      highRisk: true,
      category: "config_overwrite",
      reason: `mutation of live config ${filePath}`,
      assetPaths: [],
      command: text,
    };
  }
  return { highRisk: false, assetPaths: [] };
}
