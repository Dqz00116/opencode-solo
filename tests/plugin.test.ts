import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Plugin } from "@opencode/plugin";
import plugin, { getDiskReceipt, sanitizeJsonMetadata } from "../src/index";
import { createHarness } from "./helpers";

function assertStrictSchemaJson(value: unknown, trail = "$"): void {
  if (value === null) return;
  const t = typeof value;
  if (t === "string" || t === "boolean") return;
  if (t === "number") {
    expect(Number.isFinite(value), `${trail} must be finite`).toBe(true);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      expect(item !== undefined, `${trail}[${i}] must not be undefined`).toBe(true);
      assertStrictSchemaJson(item, `${trail}[${i}]`);
    });
    return;
  }
  if (t === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      expect(v !== undefined, `${trail}.${k} must not be undefined`).toBe(true);
      assertStrictSchemaJson(v, `${trail}.${k}`);
    }
    return;
  }
  throw new Error(`${trail} has non-JSON type ${t}`);
}

describe("Solo 3.0 zero-tool guardrail plugin", () => {
  test("defines opencode-solo, registers 0 custom tools, 4 hooks, and idempotent cleanup", async () => {
    expect(plugin.id).toBe("opencode-solo");
    expect(typeof plugin.setup).toBe("function");
    const sample = Plugin.define({ id: "probe", setup: () => {} });
    expect(sample.id).toBe("probe");

    const h = await createHarness();
    try {
      expect(h.toolTransformCalls).toBe(0);
      expect(h.tools.size).toBe(0);
      expect(h.hooks.permission.has("evaluate")).toBe(true);
      expect(h.hooks.tool.has("execute.before")).toBe(true);
      expect(h.hooks.tool.has("execute.after")).toBe(true);
      expect(h.hooks.session.has("experimental.idle")).toBe(true);
      expect(h.registrationCount()).toBe(4);

      await h.pluginCleanup();
      expect(h.disposeCalls()).toBe(4);
      await h.pluginCleanup();
      expect(h.disposeCalls()).toBe(4);
    } finally {
      await h.cleanup();
    }
  });

  test("hook 1: symlink-safe sandbox blocks explore mutations and restricts verify to tempDir", async () => {
    const h = await createHarness();
    try {
      const workspaceFile = path.join(h.projectDir, "src/app.ts");
      fs.mkdirSync(path.dirname(workspaceFile), { recursive: true });
      fs.writeFileSync(workspaceFile, "export const x = 1;\n");

      // explore blocked on edit/write/patch in both hooks
      const expPerm = await h.fireHook("permission", "evaluate", {
        sessionID: "ses_1", agent: "explore", action: "edit", resources: [workspaceFile], effect: "allow",
      });
      expect(expPerm.effect).toBe("deny");

      await expect(
        h.fireHook("tool", "execute.before", {
          tool: "write", agent: "explore", sessionID: "ses_1", id: "c1", input: { filePath: workspaceFile },
        }),
      ).rejects.toThrow(/explore is read-only/i);

      // verify allowed inside tempDir
      const okProbe = path.join(h.tempDir, "probe.ts");
      const verifyOkPerm = await h.fireHook("permission", "evaluate", {
        sessionID: "ses_2", agent: "verify", action: "edit", resources: [okProbe], effect: "allow",
      });
      expect(verifyOkPerm.effect).toBe("allow");

      await h.fireHook("tool", "execute.before", {
        tool: "write", agent: "verify", sessionID: "ses_2", id: "c2", input: { path: okProbe },
      });

      // verify blocked outside tempDir & fails closed when target path cannot be extracted
      const verifyOutside = await h.fireHook("permission", "evaluate", {
        sessionID: "ses_2", agent: "verify", action: "edit", resources: [workspaceFile], effect: "allow",
      });
      expect(verifyOutside.effect).toBe("deny");

      const verifyEmptyPerm = await h.fireHook("permission", "evaluate", {
        sessionID: "ses_2", agent: "verify", action: "patch", resources: [], effect: "allow",
      });
      expect(verifyEmptyPerm.effect).toBe("deny");

      await expect(
        h.fireHook("tool", "execute.before", {
          tool: "patch", agent: "verify", sessionID: "ses_2", id: "c3", input: { patchText: "no header" },
        }),
      ).rejects.toThrow(/verify may only write/i);

      // verify symlink escape (both existing symlink and dangling symlink) blocked
      const existingEscape = path.join(h.tempDir, "escape-existing.ts");
      fs.symlinkSync(workspaceFile, existingEscape);
      const danglingEscape = path.join(h.tempDir, "escape-dangling.ts");
      fs.symlinkSync(path.join(h.projectDir, "src/new-file.ts"), danglingEscape);

      for (const escapePath of [existingEscape, danglingEscape]) {
        const perm = await h.fireHook("permission", "evaluate", {
          sessionID: "ses_2", agent: "verify", action: "edit", resources: [escapePath], effect: "allow",
        });
        expect(perm.effect).toBe("deny");

        await expect(
          h.fireHook("tool", "execute.before", {
            tool: "apply_patch",
            agent: "verify",
            sessionID: "ses_2",
            id: "c_esc",
            input: { patchText: `*** Update File: ${escapePath}\n@@\n+bad` },
          }),
        ).rejects.toThrow(/verify may only write/i);
      }
    } finally {
      await h.cleanup();
    }
  });

  test("hook 2: irreversible VCS & binary asset actions trigger effect = ask without overriding deny", async () => {
    const h = await createHarness();
    try {
      const riskyShells = [
        'git commit -m "ship"',
        'git -C . commit -m "ship"',
        "git -c user.name=bot push origin main",
        "git reset --hard HEAD~1",
        'svn --username alice commit -m "ship"',
        "svn revert -R .",
        'sh -c "git -C /repo commit -m nested"',
        'bash -lc "env -u GIT_DIR git push"',
        "rm -f Content/Hero.uasset",
        "echo bad > Content/Level.umap",
        "git rm Content/Hero.uasset",
      ];
      for (const cmd of riskyShells) {
        const ev = await h.fireHook("permission", "evaluate", {
          sessionID: "ses_1", agent: "solo", action: "shell", resources: [cmd], effect: "allow",
        });
        expect(ev.effect, `expected ask for: ${cmd}`).toBe("ask");
        expect(typeof ev.message).toBe("string");
      }

      const safeShells = ["git status", "git diff Content/Hero.uasset", "svn status", "ls Content/Hero.uasset"];
      for (const cmd of safeShells) {
        const ev = await h.fireHook("permission", "evaluate", {
          sessionID: "ses_1", agent: "solo", action: "shell", resources: [cmd], effect: "allow",
        });
        expect(ev.effect, `expected allow for: ${cmd}`).toBe("allow");
      }

      const assetEdit = await h.fireHook("permission", "evaluate", {
        sessionID: "ses_1", agent: "editor", action: "edit", resources: ["Content/Map.umap"], effect: "allow",
      });
      expect(assetEdit.effect).toBe("ask");

      // Never downgrade an existing deny (e.g. explore editing a .uasset)
      const exploreAsset = await h.fireHook("permission", "evaluate", {
        sessionID: "ses_1", agent: "explore", action: "edit", resources: ["Content/Hero.uasset"], effect: "allow",
      });
      expect(exploreAsset.effect).toBe("deny");
    } finally {
      await h.cleanup();
    }
  });

  test("hook 2b: execute.before forces required confirmation (bypass-proof) without double-prompting", async () => {
    const h = await createHarness();
    try {
      // Safe shell and normal source file edit do not call ctx.permission.assert
      await h.fireHook("tool", "execute.before", {
        tool: "shell", agent: "solo", sessionID: "ses_1", messageID: "msg_1", id: "call_safe_1",
        input: { command: "git status" },
      });
      await h.fireHook("tool", "execute.before", {
        tool: "edit", agent: "editor", sessionID: "ses_1", messageID: "msg_1", id: "call_safe_2",
        input: { filePath: path.join(h.projectDir, "src/app.ts") },
      });
      expect(h.permissionAsserts.length).toBe(0);

      // 1. Irreversible shell (git push) forces metadata.required === true, save === undefined, effect = "ask"
      await h.fireHook("tool", "execute.before", {
        tool: "shell", agent: "solo", sessionID: "ses_1", messageID: "msg_1", id: "call_push",
        input: { command: "git push origin main" },
      });
      expect(h.permissionAsserts.length).toBe(1);
      const pushAssert = h.permissionAsserts[0]!;
      expect(pushAssert.input.action).toBe("shell");
      expect(pushAssert.input.resources).toEqual(["git push origin main"]);
      expect(pushAssert.input.metadata?.required).toBe(true);
      expect(typeof pushAssert.input.metadata?.soloNonce).toBe("string");
      expect(pushAssert.input.save).toBeUndefined();
      expect("save" in pushAssert.input).toBe(false);
      expect(pushAssert.input.source).toEqual({ type: "tool", messageID: "msg_1", id: "call_push" });
      expect(pushAssert.evaluation.effect).toBe("ask");
      expect(String(pushAssert.evaluation.message)).toMatch(/git push/i);

      // Subsequent internal ShellTool.prepare permission.evaluate for the same source.id does NOT re-trigger ask
      const followUpPush = await h.fireHook("permission", "evaluate", {
        sessionID: "ses_1", agent: "solo", action: "shell", resources: ["git push origin main"],
        source: { type: "tool", messageID: "msg_1", id: "call_push" }, effect: "allow",
      });
      expect(followUpPush.effect).toBe("allow");

      // execute.after clears approval; later evaluate with the same source.id triggers ask again
      await h.fireHook("tool", "execute.after", {
        tool: "shell", agent: "solo", sessionID: "ses_1", messageID: "msg_1", id: "call_push",
        status: "completed", input: { command: "git push origin main" }, result: { content: "ok" },
      });
      const afterClearPush = await h.fireHook("permission", "evaluate", {
        sessionID: "ses_1", agent: "solo", action: "shell", resources: ["git push origin main"],
        source: { type: "tool", messageID: "msg_1", id: "call_push" }, effect: "allow",
      });
      expect(afterClearPush.effect).toBe("ask");

      // 2. bash tool alias + git -C repo commit normalizes action to "shell"
      await h.fireHook("tool", "execute.before", {
        tool: "bash", agent: "solo", sessionID: "ses_1", messageID: "msg_2", id: "call_commit",
        input: { command: 'git -C repo commit -m "ship"' },
      });
      expect(h.permissionAsserts.length).toBe(2);
      const commitAssert = h.permissionAsserts[1]!;
      expect(commitAssert.input.action).toBe("shell");
      expect(commitAssert.input.metadata?.required).toBe(true);
      expect(commitAssert.input.save).toBeUndefined();
      expect(commitAssert.evaluation.effect).toBe("ask");
      expect(String(commitAssert.evaluation.message)).toMatch(/git commit/i);

      // 3. Binary asset (.uasset) edit triggers required confirmation and skips double-prompting
      const assetPath = path.join(h.projectDir, "Content/Hero.uasset");
      await h.fireHook("tool", "execute.before", {
        tool: "edit", agent: "editor", sessionID: "ses_1", messageID: "msg_3", id: "call_uasset",
        input: { filePath: assetPath },
      });
      expect(h.permissionAsserts.length).toBe(3);
      const assetAssert = h.permissionAsserts[2]!;
      expect(assetAssert.input.action).toBe("edit");
      expect(assetAssert.input.resources).toEqual([assetPath]);
      expect(assetAssert.input.metadata?.required).toBe(true);
      expect(assetAssert.input.save).toBeUndefined();
      expect(assetAssert.evaluation.effect).toBe("ask");

      const followUpAsset = await h.fireHook("permission", "evaluate", {
        sessionID: "ses_1", agent: "editor", action: "edit", resources: [assetPath],
        source: { type: "tool", messageID: "msg_3", id: "call_uasset" }, effect: "allow",
      });
      expect(followUpAsset.effect).toBe("allow");

      // Clearing also happens when execute.after has status: "error"
      await h.fireHook("tool", "execute.after", {
        tool: "edit", agent: "editor", sessionID: "ses_1", messageID: "msg_3", id: "call_uasset",
        status: "error", input: { filePath: assetPath }, error: new Error("disk full"),
      });
      const afterErrAsset = await h.fireHook("permission", "evaluate", {
        sessionID: "ses_1", agent: "editor", action: "edit", resources: [assetPath],
        source: { type: "tool", messageID: "msg_3", id: "call_uasset" }, effect: "allow",
      });
      expect(afterErrAsset.effect).toBe("ask");

      // 4. User rejection in ctx.permission.assert rejects execute.before and blocks the tool
      h.setPermissionAskHandler(() => false);
      await expect(
        h.fireHook("tool", "execute.before", {
          tool: "shell", agent: "solo", sessionID: "ses_1", messageID: "msg_4", id: "call_reject",
          input: { command: "git reset --hard HEAD~1" },
        }),
      ).rejects.toThrow(/git reset --hard/i);

      // Rejected call must NOT be recorded as approved
      const afterReject = await h.fireHook("permission", "evaluate", {
        sessionID: "ses_1", agent: "solo", action: "shell", resources: ["git reset --hard HEAD~1"],
        source: { type: "tool", messageID: "msg_4", id: "call_reject" }, effect: "allow",
      });
      expect(afterReject.effect).toBe("ask");
    } finally {
      await h.cleanup();
    }

    // 5. CodeMode remapped outer source.id is captured via soloNonce and cleaned up on execute.after
    const cm = await createHarness({
      remapSource: (source) => (source ? { ...source, id: `outer_${source.id}` } : source),
    });
    try {
      await cm.fireHook("tool", "execute.before", {
        tool: "shell", agent: "solo", sessionID: "ses_cm", messageID: "msg_cm", id: "inner_1",
        input: { command: "git push" },
      });
      const cmFollowUp = await cm.fireHook("permission", "evaluate", {
        sessionID: "ses_cm", agent: "solo", action: "shell", resources: ["git push"],
        source: { type: "tool", messageID: "msg_cm", id: "outer_inner_1" }, effect: "allow",
      });
      expect(cmFollowUp.effect).toBe("allow");

      await cm.fireHook("tool", "execute.after", {
        tool: "shell", agent: "solo", sessionID: "ses_cm", messageID: "msg_cm", id: "inner_1",
        status: "completed", input: { command: "git push" }, result: { content: "ok" },
      });
      const cmAfterClear = await cm.fireHook("permission", "evaluate", {
        sessionID: "ses_cm", agent: "solo", action: "shell", resources: ["git push"],
        source: { type: "tool", messageID: "msg_cm", id: "outer_inner_1" }, effect: "allow",
      });
      expect(cmAfterClear.effect).toBe("ask");
    } finally {
      await cm.cleanup();
    }
  });

  test("hook 3: subagent sessionID self-healing strips unknown/malformed IDs and keeps valid child IDs", async () => {
    const h = await createHarness();
    try {
      // Malformed / unknown sessionID silently stripped without altering prompt
      const bad = await h.fireHook("tool", "execute.before", {
        tool: "subagent", agent: "solo", sessionID: "ses_parent", id: "c1",
        input: { agent: "explore", prompt: "Find foo", sessionID: "ses" },
      });
      expect("sessionID" in bad.input).toBe(false);
      expect(bad.input.prompt).toBe("Find foo");

      // Record valid child session on execute.after
      await h.fireHook("tool", "execute.after", {
        tool: "subagent", agent: "solo", sessionID: "ses_parent", id: "c1", status: "completed",
        input: { agent: "explore", prompt: "Find foo" },
        result: { content: "Found foo", metadata: { sessionID: "ses_valid_child" } },
      });

      // Same parent preserves valid child sessionID
      const warm = await h.fireHook("tool", "execute.before", {
        tool: "subagent", agent: "solo", sessionID: "ses_parent", id: "c2",
        input: { agent: "explore", prompt: "Check bar", sessionID: "ses_valid_child" },
      });
      expect(warm.input.sessionID).toBe("ses_valid_child");

      // Different parent cannot hijack another parent's child sessionID
      const cross = await h.fireHook("tool", "execute.before", {
        tool: "subagent", agent: "solo", sessionID: "ses_other_parent", id: "c3",
        input: { agent: "explore", prompt: "Check bar", sessionID: "ses_valid_child" },
      });
      expect("sessionID" in cross.input).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  test("hook 4: sync and async experimental.idle disk receipts with strict Schema.Json metadata", async () => {
    const clean = sanitizeJsonMetadata({
      ok: true,
      undef: undefined,
      nan: Number.NaN,
      inf: Number.POSITIVE_INFINITY,
      nested: { arr: [1, undefined, Number.NEGATIVE_INFINITY], drop: undefined },
    });
    assertStrictSchemaJson(clean);
    expect("undef" in clean).toBe(false);
    expect(clean.nan).toBeNull();
    expect(clean.inf).toBeNull();
    expect((clean.nested as any).arr).toEqual([1, null, null]);

    const h = await createHarness();
    try {
      const aPath = path.join(h.projectDir, "src/a.ts");
      const bPath = path.join(h.projectDir, "src/b.ts");
      const ignoredPath = path.join(h.projectDir, "node_modules/pkg/index.js");
      fs.mkdirSync(path.dirname(aPath), { recursive: true });
      fs.mkdirSync(path.dirname(ignoredPath), { recursive: true });
      fs.writeFileSync(aPath, "export const a = 1;\n");
      fs.writeFileSync(bPath, "export const b = 1;\n");
      fs.writeFileSync(ignoredPath, "module.exports = 1;\n");

      // Sync editor run with 0 changes
      await h.fireHook("tool", "execute.before", {
        tool: "subagent", agent: "solo", sessionID: "ses_p", id: "call_sync_0",
        input: { agent: "editor", prompt: "noop" },
      });
      const sync0 = await h.fireHook("tool", "execute.after", {
        tool: "subagent", agent: "solo", sessionID: "ses_p", id: "call_sync_0", status: "completed",
        input: { agent: "editor", prompt: "noop" },
        result: { content: "Done", metadata: { sessionID: "ses_ed_0", stale: undefined, bad: Number.NaN } },
      });
      expect(String(sync0.result.content)).toContain("[disk receipt: 0 files changed on disk]");
      assertStrictSchemaJson(sync0.result.metadata);
      expect("stale" in sync0.result.metadata).toBe(false);
      expect(sync0.result.metadata.bad).toBeNull();
      expect(sync0.result.metadata.diskReceipt).toEqual({ modified: [], added: [], deleted: [] });

      // Sync editor run with modified, added, deleted (and ignored node_modules edit)
      await h.fireHook("tool", "execute.before", {
        tool: "subagent", agent: "solo", sessionID: "ses_p", id: "call_sync_1",
        input: { agent: "editor", prompt: "edit files" },
      });
      fs.writeFileSync(aPath, "export const a = 2;\n");
      fs.unlinkSync(bPath);
      fs.writeFileSync(path.join(h.projectDir, "src/c.ts"), "export const c = 3;\n");
      fs.writeFileSync(ignoredPath, "module.exports = 2;\n");

      const sync1 = await h.fireHook("tool", "execute.after", {
        tool: "subagent", agent: "solo", sessionID: "ses_p", id: "call_sync_1", status: "completed",
        input: { agent: "editor", prompt: "edit files" },
        result: { content: "Edited", metadata: { sessionID: "ses_ed_1" } },
      });
      expect(String(sync1.result.content)).toContain(
        "[disk receipt: 3 files changed (modified: src/a.ts; added: src/c.ts; deleted: src/b.ts)]",
      );
      assertStrictSchemaJson(sync1.result.metadata);
      expect(sync1.result.metadata.diskReceipt).toEqual({
        modified: ["src/a.ts"],
        added: ["src/c.ts"],
        deleted: ["src/b.ts"],
      });

      // Async background launch must NOT emit premature 0-files receipt, then verifies on experimental.idle
      await h.fireHook("tool", "execute.before", {
        tool: "subagent", agent: "solo", sessionID: "ses_p", id: "call_async_1",
        input: { agent: "editor", prompt: "async edit" },
      });
      const asyncLaunch = await h.fireHook("tool", "execute.after", {
        tool: "subagent", agent: "solo", sessionID: "ses_p", id: "call_async_1", status: "completed",
        input: { agent: "editor", prompt: "async edit" },
        result: { content: "The subagent is working in the background (sessionID: ses_async_child)", metadata: {} },
      });
      expect(String(asyncLaunch.result.content)).not.toContain("[disk receipt:");
      expect(getDiskReceipt("ses_async_child")).toBeUndefined();

      // Background editor mutates file before going idle
      fs.writeFileSync(aPath, "export const a = 3;\n");
      await h.fireHook("session", "experimental.idle", { sessionID: "ses_async_child", background: [] });

      const asyncReceipt = getDiskReceipt("ses_async_child");
      expect(asyncReceipt).toEqual({ modified: ["src/a.ts"], added: [], deleted: [] });
      assertStrictSchemaJson(asyncReceipt);
    } finally {
      await h.cleanup();
    }
  });
});
