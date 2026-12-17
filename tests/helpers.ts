import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import plugin from "../src/index";

export interface PermissionAssertRecord {
  input: Record<string, any>;
  evaluation: Record<string, any>;
}

export interface HarnessOptions {
  projectDir?: string;
  tempDir?: string;
  pluginOptions?: Record<string, any>;
  defaultPermissionEffect?: "allow" | "ask" | "deny";
  onPermissionAsk?: (record: PermissionAssertRecord) => boolean | Promise<boolean>;
  remapSource?: (source: { type: "tool"; messageID: string; id: string } | undefined) => { type: "tool"; messageID: string; id: string } | undefined;
}

export interface Harness {
  projectDir: string;
  tempDir: string;
  tools: Map<string, any>;
  toolTransformCalls: number;
  permissionAsserts: PermissionAssertRecord[];
  setPermissionAskHandler: (fn: (record: PermissionAssertRecord) => boolean | Promise<boolean>) => void;
  hooks: {
    tool: Map<string, Function[]>;
    session: Map<string, Function[]>;
    permission: Map<string, Function[]>;
  };
  pluginCleanup: () => Promise<void>;
  cleanup: () => Promise<void>;
  fireHook: (domain: "tool" | "session" | "permission", name: string, event: any) => Promise<any>;
  disposeCalls: () => number;
  registrationCount: () => number;
}

export async function createHarness(options?: HarnessOptions): Promise<Harness> {
  const projectDir = options?.projectDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "solo-project-"));
  const tempDir = options?.tempDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "solo-tmp-"));
  const tools = new Map<string, any>();
  const hooks: Harness["hooks"] = { tool: new Map(), session: new Map(), permission: new Map() };
  const permissionAsserts: PermissionAssertRecord[] = [];
  let permissionAskHandler: (record: PermissionAssertRecord) => boolean | Promise<boolean> =
    options?.onPermissionAsk ?? (() => true);
  let toolTransformCalls = 0;
  let disposeCallCount = 0;
  let registrationCount = 0;

  const makeReg = () => {
    registrationCount++;
    let disposed = false;
    return {
      dispose: async () => {
        if (disposed) return;
        disposed = true;
        disposeCallCount++;
      },
    };
  };

  const addHook = (domain: keyof Harness["hooks"], name: string, cb: Function) => {
    const list = hooks[domain].get(name) ?? [];
    list.push(cb);
    hooks[domain].set(name, list);
    return makeReg();
  };

  const ctx: any = {
    location: { directory: projectDir, project: { id: "proj_test", directory: projectDir, canonical: projectDir } },
    options: { tempDir, ...(options?.pluginOptions ?? {}) },
    tool: {
      transform: async () => {
        toolTransformCalls++;
        return makeReg();
      },
      hook: async (name: string, cb: Function) => addHook("tool", name, cb),
      list: async () => [...tools.values()],
      reload: async () => {},
    },
    session: { hook: async (name: string, cb: Function) => addHook("session", name, cb) },
    permission: {
      hook: async (name: string, cb: Function) => addHook("permission", name, cb),
      assert: async (input: Record<string, any>) => {
        const source = options?.remapSource ? options.remapSource(input.source) : input.source;
        const evaluation: Record<string, any> = {
          sessionID: input.sessionID,
          agent: input.agent,
          action: input.action,
          resources: input.resources,
          metadata: input.metadata,
          source,
          effect: options?.defaultPermissionEffect ?? "allow",
        };
        for (const cb of hooks.permission.get("evaluate") ?? []) await cb(evaluation);
        const record: PermissionAssertRecord = { input, evaluation };
        permissionAsserts.push(record);
        if (evaluation.effect === "deny") {
          throw new Error(evaluation.message ?? "Permission denied");
        }
        if (evaluation.effect === "ask") {
          const approved = await permissionAskHandler(record);
          if (!approved) {
            throw new Error(evaluation.message ?? "User rejected permission");
          }
        }
      },
    },
  };

  const setupCleanup = await plugin.setup(ctx);
  const pluginCleanup = typeof setupCleanup === "function" ? async () => setupCleanup() : async () => {};

  return {
    projectDir,
    tempDir,
    tools,
    get toolTransformCalls() {
      return toolTransformCalls;
    },
    permissionAsserts,
    setPermissionAskHandler: (fn) => {
      permissionAskHandler = fn;
    },
    hooks,
    pluginCleanup,
    cleanup: async () => {
      await pluginCleanup();
      fs.rmSync(projectDir, { recursive: true, force: true });
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
    fireHook: async (domain, name, event) => {
      for (const cb of hooks[domain].get(name) ?? []) await cb(event);
      return event;
    },
    disposeCalls: () => disposeCallCount,
    registrationCount: () => registrationCount,
  };
}
