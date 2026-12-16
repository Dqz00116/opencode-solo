import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import plugin from "../src/index";

export interface HarnessOptions {
  projectDir?: string;
  pluginOptions?: Record<string, any>;
  tempDir?: string;
}

export interface Harness {
  projectDir: string;
  tempDir: string;
  ctx: any;
  plugin: typeof plugin;
  tools: Map<string, any>;
  hooks: {
    tool: Map<string, Function[]>;
    session: Map<string, Function[]>;
    permission: Map<string, Function[]>;
    shell: Map<string, Function[]>;
  };
  pluginCleanup: () => Promise<void>;
  cleanup: () => Promise<void>;
  executeTool: (
    name: string,
    input: any,
    opts?: { sessionID?: string; agent?: string; id?: string; signal?: AbortSignal },
  ) => Promise<any>;
  fireHook: (
    domain: "tool" | "session" | "permission" | "shell",
    name: string,
    event: any,
  ) => Promise<any>;
  replayToolTransforms: () => string[];
  transformReturnKinds: Array<"sync" | "thenable">;
  disposeCalls: () => number;
  registrationCount: () => number;
}

export function uniqueTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function createHarness(options?: HarnessOptions): Promise<Harness> {
  const projectDir =
    options?.projectDir ?? fs.mkdtempSync(path.join(os.tmpdir(), "solo-project-"));
  const tempDir = options?.tempDir ?? path.join(os.tmpdir(), "opencode");
  const tools = new Map<string, any>();
  const hooks: Harness["hooks"] = {
    tool: new Map(),
    session: new Map(),
    permission: new Map(),
    shell: new Map(),
  };
  const toolCallbacks: Array<(editor: any) => unknown> = [];
  const transformReturnKinds: Array<"sync" | "thenable"> = [];
  let disposeCallCount = 0;
  let registrationCount = 0;

  const makeRegistration = () => {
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

  const makeEditor = (targetTools: Map<string, any>) => {
    return {
      namespace: (_ns: any) => {
        // Namespace is carried via tool.options.namespace in effective name computation.
      },
      add: (tool: any) => {
        const ns = tool?.options?.namespace;
        const effective = ns ? `${String(ns)}_${String(tool.name)}` : String(tool.name);
        targetTools.set(effective, { ...tool, effectiveName: effective });
      },
      list: () => [...targetTools.values()],
      get: (id: string) => targetTools.get(id),
      update: (_id: string, _update: any) => {},
      remove: (id: string) => {
        targetTools.delete(id);
      },
    };
  };

  const addHook = (
    domain: keyof Harness["hooks"],
    name: string,
    callback: Function,
  ): { dispose: () => Promise<void> } => {
    const list = hooks[domain].get(name) ?? [];
    list.push(callback);
    hooks[domain].set(name, list);
    return makeRegistration();
  };

  const ctx: any = {
    location: {
      directory: projectDir,
      project: { id: "proj_test", directory: projectDir, canonical: projectDir },
    },
    options: options?.pluginOptions ?? {},
    tool: {
      transform: async (callback: (editor: any) => unknown) => {
        toolCallbacks.push(callback);
        const editor = makeEditor(tools);
        const ret = callback(editor);
        transformReturnKinds.push(
          ret && typeof (ret as any).then === "function" ? "thenable" : "sync",
        );
        return makeRegistration();
      },
      hook: async (name: string, callback: Function) => addHook("tool", name, callback),
      list: async () => [...tools.values()],
      reload: async () => {},
    },
    session: {
      hook: async (name: string, callback: Function) => addHook("session", name, callback),
    },
    permission: {
      hook: async (name: string, callback: Function) => addHook("permission", name, callback),
    },
    shell: {
      hook: async (name: string, callback: Function) => addHook("shell", name, callback),
    },
  };

  const setupCleanup = await plugin.setup(ctx);
  const pluginCleanup =
    typeof setupCleanup === "function" ? async () => setupCleanup() : async () => {};

  const executeTool: Harness["executeTool"] = async (name, input, opts) => {
    const tool = tools.get(name);
    if (!tool) throw new Error(`Tool not registered: ${name}`);
    const controller = new AbortController();
    const context = {
      sessionID: opts?.sessionID ?? "ses_test_root",
      agent: opts?.agent ?? "solo",
      messageID: "msg_test",
      id: opts?.id ?? "call_test",
      signal: opts?.signal ?? controller.signal,
      progress: async () => {},
    };
    return await tool.execute(input, context);
  };

  const fireHook: Harness["fireHook"] = async (domain, name, event) => {
    const list = hooks[domain].get(name) ?? [];
    for (const callback of list) {
      await callback(event);
    }
    return event;
  };

  const replayToolTransforms = (): string[] => {
    const ephemeral = new Map<string, any>();
    for (const callback of toolCallbacks) {
      const before = transformReturnKinds.length;
      const editor = makeEditor(ephemeral);
      const ret = callback(editor);
      const kind = ret && typeof (ret as any).then === "function" ? "thenable" : "sync";
      // Do not grow recorded arrays for replays; only record during setup.
      if (before < 0) transformReturnKinds.push(kind);
    }
    return [...ephemeral.keys()].sort();
  };

  return {
    projectDir,
    tempDir,
    ctx,
    plugin,
    tools,
    hooks,
    pluginCleanup,
    cleanup: async () => {
      await pluginCleanup();
      fs.rmSync(projectDir, { recursive: true, force: true });
    },
    executeTool,
    fireHook,
    replayToolTransforms,
    transformReturnKinds,
    disposeCalls: () => disposeCallCount,
    registrationCount: () => registrationCount,
  };
}
